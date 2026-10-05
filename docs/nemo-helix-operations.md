# NeMo Helix: operations

Status: prototype (branch `nv-bp-comm`). How to install, configure, upgrade and
remove NeMo Helix (the UI's **Agentic Platform**) on an AI Factory cluster, and how
to fix the problems seen so far. Architecture and code: [nemo-helix-feature.md](nemo-helix-feature.md).

Prerequisites (storage, GPU Operator, Volcano, Kyverno, OpenSandbox, OpenShell and
Agent Sandbox) are covered in [nemo-helix-prerequisites.md](nemo-helix-prerequisites.md)
and, step by step, in [nemo-helix-prerequisites-install.md](nemo-helix-prerequisites-install.md).
This page does not repeat them.

## 1. Install

### Which Blueprint

| Blueprint | File | Components | Use |
|---|---|---|---|
| Bundled `nvidia-nemo-helix` 0.7.0 | `charts/aif-operator/files/blueprints/nvidia-nemo-helix-0-7-0.yaml` | Helix (GHCR nightly, `vendor: nvidia`), OpenShell gateway (default off) | Product path. Needs the NVIDIA credential and a current nightly `chartVersion`. Not installed live yet: NGC 0.7.0 returned 403 |
| Dev example `nemo-helix-dev` 0.5.1 | `examples/nemo-helix/blueprint-nemo-helix-arm64-dev.yaml` | Helix from our arm64 build, Volcano, Kyverno, OpenSandbox, OpenShell gateway (all optional components default off) | arm64 kind + Rancher dev loop. Carries the agent values (`docker_executor`, `default_image`, `gateway_url_override`) |

The dev example needs the arm64 images and chart from
[build/nemo-helix-arm64/BUILDING.md](../build/nemo-helix-arm64/BUILDING.md), the
patched overlay for agents in OpenShell, and the agent image from
[build/helix-fabric-agent/BUILDING.md](../build/helix-fabric-agent/BUILDING.md).
The registry is private: kind-load the images or add a pull Secret and a ClusterRepo
auth Secret as BUILDING.md describes.

### Steps

1. Prepare storage: a ReadWriteMany StorageClass for the 200Gi jobs volume, or on a
   single node override `core.storage.accessModes` to `[ReadWriteOnce]`.
2. For the bundled Blueprint, configure the NVIDIA credential in AI Factory Settings.
3. In Settings, add the custom repositories the Blueprint names: `nemo-helix-nightly`
   and `openshell` for the bundled one; `openshell`, `volcano-sh` and `kyverno` for
   the dev example ([table](nemo-helix-prerequisites.md#chart-repositories)).
4. If you enable the OpenShell gateway, install the Agent Sandbox controller first
   ([install guide, section 4](nemo-helix-prerequisites-install.md#4-openshell-gateway--agent-sandbox)).
5. In the UI, open **Agentic Platform → Overview → Enable**, pick the Blueprint, and
   choose the optional components. The Overview preflight warns about missing amd64
   nodes, RWX storage and GPUs.
6. Wait for the AIWorkload to reach Running (about 1–10 minutes). The Overview then
   shows the instance, its version and the `/status` service list.

Install from the UI or the operator REST API (`POST /api/v1/namespaces/{ns}/aiworkloads`
with `deployStrategy: FleetBundle`). An AIWorkload applied with `kubectl` creates no
HelmOps. AIWorkload names must be unique across namespaces: the HelmOp is
`<workload>-<chart>` in `fleet-local`.

Install only one Helix per cluster. The OpenShell gateway, Volcano, Kyverno and the
OpenSandbox controller are cluster-wide.

## 2. Post-install steps that remain manual

### OpenShell inference provider and route

Sandboxed agents call `https://inference.local/v1`. The gateway forwards that to one
provider and one model for the whole gateway. Register the Helix Inference Gateway as
the provider and set the route, as in
[nemo-helix-ollama-integration.md, section 5](nemo-helix-ollama-integration.md#5-use-it-from-openshell-agents-inferencelocal):

- provider type `openai`, base URL
  `http://nemo-helix-api.<helix-ns>.svc.cluster.local:8080/apis/inference-gateway/v2/workspaces/<ws>/openai/-/v1`;
- `openshell inference set --provider <provider> --model <ws>/<model-entity>`. Add
  `--no-verify` when the model is cold: the check otherwise times out.

The model set here applies to every sandboxed agent, whatever the agent's config
says. Changing it needs no redeploy.

### NetworkPolicy on the gateway

The gateway runs plaintext and unauthenticated, because Helix's controller cannot
mount mTLS client certificates. Restrict its port 8080 to the Helix namespace and the
gateway's own sandboxes with the `openshell-gateway-ingress` NetworkPolicy in the
[install guide](nemo-helix-prerequisites-install.md#install-the-gateway).

### Chat to sandbox agents (dev only)

The Helix API pod proxies agent chat to `http://<ws>--<sandbox>--http.openshell.localhost:8080/`.
The dev cluster uses a cluster-wide CoreDNS rewrite to the gateway Service
([install guide](nemo-helix-prerequisites-install.md#let-studio-chat-reach-sandboxes-dev-only)).
The product needs a real wildcard domain on the gateway instead.

### Agent traces

For traces from sandboxes, the Helix values need
`platformConfig.agents.deployments.gateway_url_override:
http://nemo-helix-api.nemo-helix.svc.cluster.local:8080`, and the agent's sandbox
policy needs the `helix_intake` rule (every UI preset has it). The rule pins the
namespace `nemo-helix`; another namespace needs a matching rule.

### Inference providers

Helix serves no model on a CPU cluster. Register at least one provider (an AIF Ollama
or vLLM workload, or any OpenAI-compatible URL) on **Models → Providers**. See
[nemo-helix-ollama-integration.md](nemo-helix-ollama-integration.md).

## 3. Upgrade and version pinning

- Upgrade by installing a newer Blueprint version and requesting the upgrade on the
  AIWorkload (annotation `ai-factory.suse.com/upgrade-request: <nonce>|<version>`).
  Blueprint versions of one family carry the labels
  `ai-factory.suse.com/blueprint-name` and `ai-factory.suse.com/blueprint-version`;
  without them the catalog shows separate Blueprints.
- The encryption key comes from `generatedSecrets` (`nemo-helix-encryption-key`) and
  survives upgrades and reinstalls. Installs from dev Blueprint 0.4.x or earlier used
  the chart's hook; keep `secrets.defaultEncryptionKey.existingSecret.name:
  nemo-helix-api-env` for them, or stored secrets become unreadable.
- Components added by an upgrade are tracked: `FleetBundleNames` is now a grow-only
  union recomputed every reconcile, so their HelmOps are cleaned up on delete.
- Pins: the dev build is Helix commit `bbcf1aa6`; the Fabric agent image tag must
  match the nhx-api commit. The OpenShell gateway is `helm-chart` 0.0.116; pin the
  supervisor image tag together with the chart version. The product pin moves to NGC
  0.7.x once published; that and an amd64 validation are pending.
- Image overrides for one install (for example a patched nhx-api tag) can go through
  the AIWorkload `componentValues` instead of a new Blueprint.

## 4. CPU vs GPU behaviour

| Capability | CPU-only cluster | GPU cluster |
|---|---|---|
| Models, Playground, Evaluations, Guardrails, Auditor, Data Designer, Anonymizer, Agents, Observability, System | Work, given an inference provider | Same |
| Deployments: Ollama engine | Works (0 GPUs allowed) | Same |
| Deployments: vLLM, NIM, custom | Disabled in the UI | Built, not verified on real GPUs |
| Fine-tuning, Safe Synthesizer | Disabled in the UI | Built, not verified on real GPUs |

The UI gates on `nvidia.com/gpu` allocatable. Simulated GPUs pass that gate; GPU jobs
then schedule and fail instead of staying Pending. On a GPU-less cluster without the
gate, GPU jobs stay Pending until their TTL.

CPU throughput: expect a few tokens per second. qwen2.5:1.5b answers simple agent
questions in 25–95 s; a ReAct question can take 25 or more model calls.

## 5. Uninstall

1. Delete agent deployments first, so their sandboxes go away.
2. Delete the AIWorkload (UI or operator REST). Uninstall order is the reverse of
   install: Helix, then OpenShell, OpenSandbox, Kyverno, Volcano.
3. Clean up what Fleet leaves behind: CRDs, the component namespaces, the combined
   pull Secret, Volcano's admission Secret. The install guide lists the commands per
   component.
4. Generated-secret copies on the local cluster outlive the workload on purpose: a
   reinstall reuses the key. Delete `nemo-helix-encryption-key` only if you also
   discard Helix's data.
5. Restore CoreDNS from its backup if you added the dev rewrite; remove the Agent
   Sandbox controller if nothing else uses it.

Helix has no workspace delete API, and it does not delete an agent's ethos fileset
(the UI does when you delete the agent from it).

## 6. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| HelmOp error `could not locate a version matching` | Fleet race: right after a HelmOp is created and updated, Fleet can write its Bundle without `spec.helm.version` | Self-heals: the operator sets `ai-factory.suse.com/bundle-resync=<HelmOp generation>` on the HelmOp, once per generation. Older operators: change any annotation on the HelmOp by hand |
| Stale-HelmOp cleanup rejected by RBAC | Older operators used Update for the workload-UID label backfill; the operator's RBAC has no `update` verb on helmops | Fixed: the backfill uses Patch |
| Every Helix upgrade fails with *generated API env Secret … is missing during upgrade* | Fleet's dry run skips the chart's lookup template | Use `generatedSecrets` + `existingSecret` (bundled and dev Blueprints do), or pin `nemo-helix-api-env` for old installs |
| A cancelled or failed job keeps a pod in `ImagePullBackOff` | Helix `/cancel` returns 200 but leaves the k8s Job `platform-job-step-*` running | Delete the Job by hand: `kubectl -n <helix-ns> delete job <platform-job-step-…>`. On arm64 this happens for jobs needing `nhx-customizer-tasks` (model spec analysis, fine-tuning) |
| Postgres probes time out, nhx-api restarts (137), agent adapter start/invoke time out | Ollama with no CPU limit starves the shared node | Set a CPU limit on the Ollama workload. An Ollama that hangs at 100% CPU recovers with `kubectl rollout restart` |
| `grep --include` finds nothing inside the Helix image | The image uses BusyBox grep | Use `find … -name` with `grep`, or plain recursive grep |
| Auditor probe `goodside.Tag` failed after finishing | garak's HTML report crashes on Unicode tag characters | Leave it out (the UI does) |
| Sandboxed agent ignores its configured model | `inference.local` is one gateway-wide route | Change the route model with `openshell inference set` |
| Agent chat error "No VirtualModel" or "empty response" | Route model has no Helix virtual model, or the model returned nothing | Point the route at an existing `<ws>/<entity>`; the chat now shows the error |
| Sandbox cannot reach an in-cluster Service (ClusterIP) | OpenShell blocks private addresses by default | Add `allowed_ips` with the private ranges to the policy endpoint |
| TLS failures to an in-cluster HTTPS Service with a self-signed cert | OpenShell terminates TLS even without `protocol` | Set `tls: skip` on the endpoint (raw tunnel). Match the cert's SAN, e.g. `rancher.cattle-system`, not `.svc` |
| Agent traces missing in Observability | No `helix_intake` rule, or the sandbox resolves the short Service name | Add the rule and `gateway_url_override` (section 2) |
| Agent deployment *Serve process exited* | Helix's default `serve_workdir` `/home/sandbox` is not writable for gateway uid 1000 | `serve_workdir: /sandbox` on the `openshell` executor |
| Docker-mode agent `failed` after a node restart | Helix does not restart a sandbox whose main process died | Delete and redeploy |
| Agent chat fails with "All connection attempts failed" | `subprocess` mode: the API pod proxies to its own loopback | Use `docker` mode |
| Studio shows `ERR_NETWORK` | Empty `studio.platform_base_url` falls back to the in-cluster URL | Set it to the browser-facing URL |
| Test egress with `kubectl exec` succeeds unexpectedly | `kubectl exec` bypasses the sandbox policy | Test from the agent's network namespace (see the agent image BUILDING.md) |

Debugging garak: job storage in the nhx-api pod is `/vol/files/jobs/<ws>/<job>/`
(`run.log`, `failed_probe_logs/`).
