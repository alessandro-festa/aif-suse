# NeMo Helix prerequisites

Status: prototype (branch `nv-bp-comm`). This page lists every component that
NVIDIA NeMo Helix needs besides its own chart, and recommends where each one
should live once the feature becomes a product: the AI Factory Apps catalog or
the Rancher Apps catalog.

The Helix chart installs none of these. NVIDIA's manual steps for each of them are
in the [Helix Kubernetes setup pages](https://docs.nvidia.com/nemo-helix/documentation/kubernetes-deployment/setup/)
(`docs/set-up/helm/*.mdx` in the Helix repository).

## Prototype approach

The prototype supports **one Helix deployment per cluster**. Volcano, Kyverno
and OpenSandbox are **optional components of the Helix Blueprint itself**. They
are switched on per install through `AIWorkload.spec.componentValues[].enabled`,
which the operator already supports. A disabled component gets no HelmOp, and
disabling it later tears its HelmOp down.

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
**detects** them instead of installing them. The next section says which
catalog.

## Components and recommended placement

| Component | Needed for | Chart and version | Scope | arm64 | Recommended home | Why |
|---|---|---|---|---|---|---|
| RWX storage (Longhorn, NFS or CephFS) | Always: the 200Gi jobs/files PVC. Single-node clusters can use RWO | Longhorn, or any RWX StorageClass | Cluster | Longhorn: yes | **Rancher Apps** | General storage owned by the platform admin. Longhorn already ships as a Rancher chart. Helix only picks a StorageClass. |
| NVIDIA GPU Operator (or device plugin / DRA driver) | GPU capabilities: fine-tuning, NIM deployments, Safe Synthesizer | `gpu-operator` from NGC | Cluster | yes | **AI Factory Apps, `nvidia` library** (already listed: `gpu-operator`, `nvidia-device-plugin`, `nvidia-dra-driver-gpu`) | AI-specific and already in the AIF catalog. Helix checks `nvidia.com/gpu` allocatable and gates GPU pages. |
| Volcano | Multi-node GPU jobs (`gpu_distributed`, `volcano_job` backend) | `volcano` 1.9.0 from `https://volcano-sh.github.io/helm-charts` | Cluster (CRDs, admission webhooks, scheduler) | yes (`vc-scheduler`, `vc-webhook-manager`) | **AI Factory Apps**, new entry | A batch scheduler used here for distributed training. It is in neither the AIF catalog nor the SUSE Application Collection today. For a supported product, request Application Collection packaging. |
| Kyverno | Multi-node NCCL/EFA/RDMA injection (`multinodeNetworking.<provider>`) | `kyverno` 3.2.0 from `https://kyverno.github.io/kyverno/` | Cluster (admission webhooks) | yes | **Rancher Apps** | A general cluster policy engine that other teams often install already. Helix is one consumer, not the owner. Installing a second copy from AIF would collide with an existing one. |
| OpenSandbox (controller + server) | Sandboxed GRPO and Evaluator Gym. OpenShell cannot replace it: Helix's `sandboxed_gym` only has an OpenSandbox backend | `opensandbox-controller` 0.2.1 and `opensandbox-server` 0.1.0 from git `github.com/opensandbox-group/OpenSandbox`, tag `helm/opensandbox/0.2.2`, path `kubernetes/charts/` | Controller: cluster (CRDs `batchsandboxes`, `pools`, `sandboxsnapshots`). Server: per Helix namespace | yes (`docker.io/opensandbox/*`) | **AI Factory Apps**, new `opensandbox` library on a git-backed ClusterRepo | AI-specific: it only serves RL and Gym sandboxes. The controller is a singleton; the server is configured per Helix namespace (see below). |
| Kata Containers | Kernel-isolated OpenSandbox pods (optional) | `kata-deploy` from NGC (Helix docs use 4.0.0) | Cluster (RuntimeClass, node DaemonSet) | depends on `/dev/kvm` | **AI Factory Apps, `nvidia` library** (already listed: `kata-deploy`) | Already in the AIF catalog. Needs node preparation, so it stays a guided step. |
| OpenShell gateway + workspace | Agents deployed with the `openshell` backend, and Agent Hardener war-games | Existing AIF Blueprints `openshell-gateway` / `openshell-workspace` | Namespace (the agent-sandbox CRDs are cluster-wide) | yes (SLE BCI 16 images) | **AI Factory Apps, `openshell` library** (already listed), used through the existing Blueprints | Already an AIF feature. Helix only needs an executor pointed at the gateway. |
| Ingress / Gateway | Not needed: the UI reaches Helix through the Rancher service proxy | n/a | Cluster | n/a | **Rancher** | Only for CLI or SDK access from outside the cluster. |

## Notes for implementers

**Volcano webhook race.** Volcano 1.9.0 enables `/pods/validate` and
`/pods/mutate` admission (`custom.enabled_admissions`). If these webhooks
register before their TLS init Job finishes, pod creation can fail
cluster-wide. Whoever installs Volcano must wait for the admission init Job to
complete and for a server-side dry-run pod create to succeed. Dropping `/pods/*`
from `enabled_admissions` is a candidate mitigation, to be validated.

**OpenSandbox from git.** Point the ClusterRepo at the tag, not at `main`. `main`
has moved to chart 1.1.x under `manifests/charts/`, which does not match the
image versions in Helix's example values. Use the two separate charts rather
than the `opensandbox` umbrella: in git its dependencies are `file://` paths
and are not vendored. AIF deploys git-backed charts as a Fleet Bundle, which is
limited to about 1 MiB of unpacked chart; both charts are well under that.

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

The prototype ships this glue as a small extra chart. In the product it belongs
with the OpenSandbox catalog entry, or in the Helix enable flow for the
per-namespace parts.

**Helix values that depend on these components**, all set through
`componentValues`:

- `rbac.volcanoEnabled`
- `multinodeNetworking.<provider>`
- `sandboxClusterCapable` and `opensandbox.{domain,protocol,apiKeySecret}`
- `core.storage.{storageClass,accessModes,size}`

**Uninstall order** is the reverse of install: Helix first, then the
components. Volcano leaves its webhook configurations and admission Secret
behind; remove them explicitly.
