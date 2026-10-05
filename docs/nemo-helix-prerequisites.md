# NeMo Helix prerequisites

Status: prototype (branch `nv-bp-comm`). This page lists every component that
NVIDIA NeMo Helix needs besides its own chart, and recommends where each one
should live once the feature becomes a product: the AI Factory Apps catalog or
the Rancher Apps catalog.

The Helix chart installs none of these. NVIDIA's manual steps for each of them are
in the [Helix Kubernetes setup pages](https://docs.nvidia.com/nemo-helix/documentation/kubernetes-deployment/setup/)
(`docs/set-up/helm/*.mdx` in the Helix repository). Our copy-pasteable,
AIF-specific steps are in
[nemo-helix-prerequisites-install.md](nemo-helix-prerequisites-install.md).

## Prototype approach

The prototype supports **one Helix deployment per cluster**. Optional
components are part of the Helix Blueprint itself, marked
`defaultEnabled: false`, and switched on per install through
`AIWorkload.spec.componentValues[].enabled`. A disabled component gets no
HelmOp, and disabling it later tears its HelmOp down.

There are two Blueprints:

- **Bundled `nvidia-nemo-helix` 0.7.0**
  (`charts/aif-operator/files/blueprints/nvidia-nemo-helix-0-7-0.yaml`): Helix
  from NVIDIA's public GHCR nightly chart (`nemo-helix-nightly`), plus the OpenShell gateway
  (default off). Both come from custom repositories that the administrator
  adds in Settings first (see [Chart repositories](#chart-repositories)).
  Apart from those two documented names, bundled Blueprints may only use chart
  repositories that the operator manages
  (`TestBundledBlueprintChartReposAreSettingsManaged`). OpenSandbox has no
  public chart, so it is not bundled; Volcano and Kyverno stay in the dev
  example.
- **arm64 dev example**
  (`examples/nemo-helix/blueprint-nemo-helix-arm64-dev.yaml`): our arm64
  build, plus Volcano, Kyverno, OpenSandbox and the OpenShell gateway, all
  default off.

This works because there is only one Helix per cluster. The same components are
cluster-wide singletons: CRDs, admission webhooks and cluster-scoped
controllers. A per-instance Blueprint cannot own them in a product:

- A second Helix install with the same component enabled collides on Helm
  release and CRD ownership.
- Uninstalling one Helix removes the component from every other consumer.
- The operator applies components in parallel with no ordering, so a component
  that needs another one Ready first (Helix after Volcano's webhook) cannot be
  sequenced.

For the product, these components move to a catalog and the Helix enable flow
**detects** them instead of installing them. The section after next says which
catalog.

## Chart repositories

The operator does not create ClusterRepos for OpenShell (upstream removed them
before 2.3.0-rc.1), NeMo Helix, Volcano or Kyverno. Add them as **custom
repositories** in AI Factory → Settings, *before* installing a
NeMo Helix Blueprint. A Blueprint component names its repository by
`chartRepo`, so the **Repository Name** must match exactly.

| Repository Name | Type | URL | Credentials | Used by |
|---|---|---|---|---|
| `nemo-helix-nightly` | OCI | `oci://ghcr.io/nvidia-nemo/nemo-helix/nemo-helix` | none | Bundled Blueprint, `nemo-helix` component |
| `openshell` | OCI | `oci://ghcr.io/nvidia/openshell/helm-chart` | none | Both Blueprints, OpenShell gateway (`helm-chart`) |
| `openshell-workspace` | OCI | `oci://ghcr.io/nvidia/openshell/openshell-workspace` | none | OpenShell tenant namespaces (optional) |
| `volcano-sh` | Helm | `https://volcano-sh.github.io/helm-charts` | none | Dev example, `volcano` component |
| `kyverno` | Helm | `https://kyverno.github.io/kyverno/` | none | Dev example, `kyverno` component |

NeMo Helix comes from NVIDIA's public GHCR nightly chart, not from NGC: the NGC
repository `nvidia/nemo-helix` (`https://helm.ngc.nvidia.com/nvidia/nemo-helix`)
returned 403 for 0.7.0 even with a valid NGC key (2026-10-05). GHCR publishes
only `0.7.0-nightly-<timestamp>` prereleases, its images are multi-arch (amd64
and arm64), and **NVIDIA prunes nightlies after a few days**: the Blueprint's
pinned `chartVersion` stops resolving once its tag is gone, so bump it to a
current tag before installing.

The NVIDIA credential must still be configured in Settings: the Helix component
is `vendor: nvidia`, so the operator creates `ngc-api` (the NGC key the chart
uses for model downloads) and `ngc-secret` (pull secret for the `nvcr.io` job
images), even though the chart comes from a custom repository. Other
custom-repo components get no operator pull secrets.

The equivalent `Settings` spec:

```yaml
spec:
  customRepos:
  - {name: nemo-helix-nightly, type: oci, url: oci://ghcr.io/nvidia-nemo/nemo-helix/nemo-helix}
  - {name: openshell, type: oci, url: oci://ghcr.io/nvidia/openshell/helm-chart}
  - {name: openshell-workspace, type: oci, url: oci://ghcr.io/nvidia/openshell/openshell-workspace}
  - {name: volcano-sh, type: helm, url: https://volcano-sh.github.io/helm-charts}
  - {name: kyverno, type: helm, url: https://kyverno.github.io/kyverno/}
```

Notes:

- OpenShell publishes each chart as its own OCI repository, so the URL ends in
  the chart name. The operator does not append the chart name a second time.
- A custom repository cannot take a name that already belongs to a ClusterRepo
  without the custom-repo label. On a cluster upgraded from a fork build that
  still created these repos, delete the old ClusterRepos first; running
  workloads keep working, because their HelmOps carry the chart URL themselves.
- In an air-gapped install, point the custom repositories at your mirror.
  There is no `registryEndpoints` entry for them.

## Components and recommended placement

| Component | Needed for | Chart and version | Scope | arm64 | Recommended home | Why |
|---|---|---|---|---|---|---|
| RWX storage (Longhorn, NFS or CephFS) | Always: the 200Gi jobs/files PVC. Single-node clusters can use RWO | Longhorn, or any RWX StorageClass | Cluster | Longhorn: yes | **Rancher Apps** | General storage owned by the platform admin. Longhorn already ships as a Rancher chart. Helix only picks a StorageClass. |
| NVIDIA GPU Operator (or device plugin / DRA driver) | GPU capabilities: fine-tuning, NIM deployments, Safe Synthesizer | `gpu-operator` from NGC | Cluster | yes | **AI Factory Apps, `nvidia` library** (already listed: `gpu-operator`, `nvidia-device-plugin`, `nvidia-dra-driver-gpu`) | AI-specific and already in the AIF catalog. Helix checks `nvidia.com/gpu` allocatable and gates GPU pages. |
| Volcano | Multi-node GPU jobs (`gpu_distributed`, `volcano_job` backend) | `volcano` 1.9.0 from `https://volcano-sh.github.io/helm-charts` | Cluster (CRDs, admission webhooks, scheduler) | yes (`vc-scheduler`, `vc-webhook-manager`) | **AI Factory Apps**, new entry | A batch scheduler used here for distributed training. It is in neither the AIF catalog nor the SUSE Application Collection today. For a supported product, request Application Collection packaging. |
| Kyverno | Multi-node NCCL/EFA/RDMA injection (`multinodeNetworking.<provider>`) | `kyverno` 3.8.x from `https://kyverno.github.io/kyverno/`. Helix's `values.yaml` cites 3.2.0 only as an example; 3.9+ deprecates the `kyverno.io/v1` ClusterPolicy that Helix ships | Cluster (admission webhooks) | yes | **Rancher Apps**, from the upstream repository added under Apps → Repositories. Not the *Nirmata Kyverno* Partners chart: that is Nirmata's commercial build | A general cluster policy engine that other teams often install already. Helix is one consumer, not the owner. Installing a second copy from AIF would collide with an existing one. |
| OpenSandbox (controller + server) | Sandboxed GRPO and Evaluator Gym. OpenShell cannot replace it: Helix's `sandboxed_gym` only has an OpenSandbox backend | `opensandbox-controller` 0.2.1 and `opensandbox-server` 0.1.0 from `github.com/opensandbox-group/OpenSandbox`, tag `helm/opensandbox/0.2.2`, path `kubernetes/charts/`. Prototype: vendored in the wrapper chart `examples/nemo-helix/opensandbox/nemo-helix-opensandbox` | Controller: cluster (CRDs `batchsandboxes`, `pools`, `sandboxsnapshots`). Server: per Helix namespace | yes (`docker.io/opensandbox/*`) | **AI Factory Apps**, new `opensandbox` library. Rancher cannot index the upstream git repository (see notes), so the chart has to come from our own repository or OCI registry | AI-specific: it only serves RL and Gym sandboxes. The controller is a singleton; the server is configured per Helix namespace (see below). |
| Kata Containers | Kernel-isolated OpenSandbox pods (optional) | `kata-deploy` from NGC (Helix docs use 4.0.0) | Cluster (RuntimeClass, node DaemonSet) | depends on `/dev/kvm` | **AI Factory Apps, `nvidia` library** (already listed: `kata-deploy`) | Already in the AIF catalog. Needs node preparation, so it stays a guided step. |
| OpenShell gateway + Agent Sandbox | Agents deployed with the `openshell` backend, including Studio agents (with the dev patch, see notes). Agent Hardener war-games cannot run in-cluster at this commit (see notes) | Gateway: `helm-chart` 0.0.116 from the `openshell` repository, as a component of the Helix Blueprint (release `openshell`, namespace `openshell`). Agent Sandbox `sandbox.yaml` v1.0.4 from `kubernetes-sigs/agent-sandbox` | Gateway: namespace. Agent Sandbox: cluster (CRD `sandboxes.agents.x-k8s.io`, controller) | yes | **AI Factory Apps, `openshell` library** (already listed) | Already an AIF feature. Helix only needs an executor pointed at the gateway. |
| Ingress / Gateway | Not needed: the UI reaches Helix through the Rancher service proxy | n/a | Cluster | n/a | **Rancher** | Only for CLI or SDK access from outside the cluster. |

## Notes for implementers

**Volcano webhook race.** Volcano 1.9.0 enables `/pods/validate` and
`/pods/mutate` admission (`custom.enabled_admissions`). If these webhooks
register before their TLS init Job finishes, pod creation can fail
cluster-wide. On the test cluster this lasted about 24 seconds, with 22
failed pod creations in unrelated namespaces. Helix uses neither pod webhook, so
the prototype drops `/pods/*` from `custom.enabled_admissions`, which leaves no
pod-wide window. Whoever installs Volcano with the defaults must still wait for
the admission init Job to complete and for a server-side dry-run pod create to
succeed.

**OpenSandbox cannot come from its git repository directly.** Rancher accepts
a tag as the `gitBranch` of a git ClusterRepo, but it refuses to index any
repository that contains a symlink, and OpenSandbox does
(`symlink found at path …/server/CLAUDE.md`). The upstream `opensandbox`
umbrella chart does not help either: in git its dependencies are `file://`
paths. The prototype therefore vendors the two charts from tag
`helm/opensandbox/0.2.2` (not `main`, which has moved to chart 1.1.x under
`manifests/charts/`) into a wrapper chart, with one patch: `configToml` goes
through `tpl`. See [its README](../examples/nemo-helix/opensandbox/README.md).
It packages to about 31 KB, far below the 1 MiB Fleet Bundle limit.

**OpenShell is not an alternative to OpenSandbox.** Helix's `sandboxed_gym`
has only the `opensandbox`, `memory` (dev/test, no isolation) and `archive`
backends. Job pods call the server through the OpenSandbox SDK. Using OpenShell
would need upstream Helix changes.

**The OpenShell gateway runs in plaintext, without authentication.** Helix's
deployments controller runs in the core-controller pod. The chart has no way
to mount client certificates there, so mTLS is not possible. The prototype sets
`server.disableTls: true` and `server.auth.allowUnauthenticatedUsers: true`. A
NetworkPolicy limits the gateway port to the Helix namespace and the gateway's
own sandboxes (see the install guide). For the product, Helix needs
certificate mounts on the controller, or the gateway needs a token mode.

**The gateway's sandbox user differs from the one Helix expects.** Gateway
0.0.116 runs the sandbox process as `sandbox`, uid 1000, with HOME
`/sandbox`. The Helix client (0.0.99) builds agent images in which `sandbox`
is uid 999 with home `/home/sandbox`. Helix's default `serve_workdir` is
`/home/sandbox`, which uid 1000 cannot enter. The agent's serve process then
never starts, and the deployment fails with *Serve process exited*. Set
`serve_workdir: /sandbox` on the `openshell` executor.

**Studio deploys to OpenShell only with a patch.** Studio's Agents page offers
the `subprocess`, `docker` and `k8s` modes, and the agents plugin requires the
executor's backend to equal the mode. `k8s` mode creates a plain Deployment with
no sandbox. The dev image carries a patch that lets `docker` mode run on an
`openshell` executor
([build/nemo-helix-arm64/BUILDING.md](../build/nemo-helix-arm64/BUILDING.md)).
It is enabled with `platformConfig.agents.deployments.docker_executor:
openshell`. The product needs this change upstream.

**Studio chat needs the gateway's sandbox hostnames to resolve in-cluster.**
The gateway publishes each sandbox as
`http://<ws>--<sandbox>--http.openshell.localhost:8080/` and routes on the
`Host` header. The Helix API pod proxies Studio chat to that URL. Inside a
pod, `*.localhost` resolves to 127.0.0.1, so chat fails with 404. The
prototype adds a CoreDNS rewrite that maps the names to the gateway Service
(see the install guide). For the product, give the gateway a real wildcard
domain (`pkiInitJob.serverDnsNames`, which becomes the gateway's
`server_sans`) with matching DNS.

**Agent logs are not shown for container agents.** Helix's agent-logs
endpoint only reads local logs of `subprocess` deployments. Studio shows *has
not produced any log output yet* for OpenShell agents. The serve log is in the
sandbox at `/tmp/nemo-serve.log`.

**Agent Hardener cannot run in-cluster at this commit.** Its plugin
(`nemo-agent-hardener-plugin`) is not installed in the `nhx-api` image. It
only drives the external `agent-hardener` CLI and a garak environment, and
that CLI is published on a private NVIDIA index only, not on PyPI. The
war-game job uses the `subprocess` executor on a host that has Docker and the
OpenShell CLI installed. Upstream marks a container executor as future work.
Studio's Agent Hardener page therefore stays absent. Revisit when upstream
ships the package and the containerised job.

**Kyverno cannot be an AIF Blueprint component today.** AIF's pull-secret
injector adds a top-level `imagePullSecrets` list, and the Kyverno chart reads
that key as a map, so rendering fails. Blueprint values cannot override
injector values. This needs an operator change (for example a `vendor` value
that skips injection).

**Disabling a component leaves debris.** When a Blueprint component is
disabled, its HelmOp goes away, but Fleet keeps the CRDs. The namespace, the
combined pull Secret, and any Secret created at runtime (Volcano's admission
Secret) are also left behind.

**OpenSandbox needs glue that no chart provides:**

- The `opensandbox-batchsandbox-template` ConfigMap, mounted by the server.
  Helix ships it as `k8s/helm/examples/opensandbox/batchsandbox-template.yaml`.
- An API-key Secret, `opensandbox-server-api-key`, in both the server namespace
  and the Helix namespace, because job pods cannot reference a Secret across
  namespaces.
- The pull Secret name `nvcrimagepullsecret`, hard-coded in the template. AIF's
  NVIDIA injector creates `ngc-secret` instead.
- `[kubernetes] namespace` in the server's `configToml` must equal the Helix
  release namespace. The chart does not template `configToml`, so the value has
  to be passed in when the namespace is known.

The prototype wrapper chart provides all four: the ConfigMap with the pull
Secret name taken from values (default `ngc-secret`), the API-key Secret in
both namespaces, and a templated `namespace`. In the product this glue belongs
with the OpenSandbox catalog entry, or in the Helix enable flow for the
per-namespace parts.

**Helix upgrades through Fleet need the encryption-key Secret pinned.** Fleet
(v0.16.2) runs a server-side dry run, where `lookup` can see the cluster, only
when it detects a `lookup` call. It detects that by parsing each template with
no functions defined except `lookup`, so any template that also calls
`include` or `fail` fails to parse and is skipped. Helix's
`api-env-secret-upgrade-check.yaml` is such a template. Its `lookup` then
returns nothing during the dry run, and every upgrade fails with *generated API
env Secret … is missing during upgrade*. The operator now creates the key itself. The Helix component declares
`generatedSecrets: [{name: nemo-helix-encryption-key, key: NHX_SECRETS_DEFAULT_ENCRYPTION_KEY}]`,
and its values set `secrets.defaultEncryptionKey.existingSecret` to that
Secret. With `existingSecret` set, the chart renders neither the generator
hook nor the upgrade check (verified with `helm template --is-upgrade` at
commit `bbcf1aa`). See "Operator support" below.

Installs from Blueprint 0.4.x or earlier used the hook. Their fix is to point
Helix at the Secret the hook generated:
`secrets.defaultEncryptionKey.existingSecret.name: nemo-helix-api-env` in
`componentValues`. Switching such an install to `generatedSecrets` would
change its key and make stored platform secrets unreadable.

**Helix values that depend on these components**, all set through
`componentValues`:

- `rbac.volcanoEnabled`
- `multinodeNetworking.<provider>`
- `sandboxClusterCapable` and `opensandbox.{domain,protocol,apiKeySecret}`
- `core.storage.{storageClass,accessModes,size}`
- `platformConfig.deployments.executors` (the `openshell` executor) and
  `platformConfig.agents.deployments.docker_executor`

**Uninstall order** is the reverse of install: Helix first, then the
components. Volcano leaves its admission Secret behind, and after a Fleet
removal its CRDs too; remove them explicitly (see the install guide).

## Operator support

Blueprint fields added for Helix. They are generic, and any Blueprint can use
them:

- **`components[].defaultEnabled`** (default true). With `false`, the component
  installs only when an AIWorkload override sets `enabled: true`. The
  controller, the REST validator and the install wizard all resolve this
  through one rule (`BlueprintComponent.EnabledFor`, and `isComponentEnabled`
  in the UI).
- **`components[].generatedSecrets[]`** (`name`, `key`, `bytes`, default 32).
  The operator generates each value once with `crypto/rand`, stores it
  base64-encoded, and creates the Secret in the component's namespace before
  the chart installs.
  - Values live in a master Secret, `aif-gen-<workload>`, in the AIWorkload's
    namespace, owned by the AIWorkload. The same name and key in two
    namespaces or two clusters get the same value.
  - Existing copies are never overwritten.
  - Local-cluster copies outlive the workload, on purpose. A reinstall seeds
    the new master from the surviving copy, so it keeps the key that its
    retained data was encrypted with (verified live).
  - Downstream clusters get the copies through a Fleet Bundle per cluster and
    namespace (`ai-gensecrets-…`), removed with the workload. Downstream
    delivery is unit-tested only; there was no downstream cluster.
- **`vendor: none`**. No credential injection at all. For charts that break
  on the injected values: Kyverno reads `imagePullSecrets` as a map.

The chart repositories are admin-added custom repositories, not operator-managed
ClusterRepos: see [Chart repositories](#chart-repositories).

Known gaps:

- NGC `nvidia/nemo-helix` 0.7.0 is not downloadable (403 with a valid key,
  2026-10-05), so the bundled Blueprint uses the GHCR nightly, whose pinned tag
  goes stale within days. The bundled Blueprint has not been installed live.
- Helix stays up with the `openshell` executor configured while the gateway is
  off: the backend opens its gRPC channel lazily, so nothing dials the gateway
  until a deployment selects that executor. This is verified in the code only,
  not live.
- The OpenSandbox wrapper chart still generates its API key with `lookup`,
  so it has the same Fleet problem Helix had. It could move to
  `generatedSecrets`: one name and key in two namespaces gets one value.
