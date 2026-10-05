# NeMo Helix multi-cluster: one central Helix, remote runtimes

**Date:** 2026-10-05
**Branch:** nv-bp-comm
**Status:** design, backed by live spikes on the kind lab (`local` + `downstream-1`).
Single-cluster design: [2026-09-30-nemo-helix-design.md](2026-09-30-nemo-helix-design.md).

## Context

The single-cluster prototype installs one Helix per cluster, with the OpenShell gateway
and every model on that same cluster. The decision taken on 2026-10-02 is to run **one
central Helix** on the Rancher management cluster and **remote runtimes** on downstream
clusters:

- agents run in OpenShell sandboxes on the cluster that should host them;
- models run where the hardware is: CPU engines anywhere, GPU engines (vLLM, NIM) on GPU
  clusters;
- central Helix keeps the control plane: agents, evaluations, guardrails, traces,
  Studio-equivalent UI.

On 2026-10-05 the main paths were proven live. The spikes and their changes are
described below; this document turns them into a product design and a build list.

## What was proven (2026-10-05)

| Path | Result | How |
|---|---|---|
| Central Helix creates and runs an agent sandbox on a remote cluster | Works | `openshell` executor pointing at the remote gateway over mTLS gRPC |
| Central Helix chats with that agent | Works with Helix patch 0004 | Patch 0004 routes the chat to the remote gateway's listener with the sandbox `Host` header |
| Remote agent uses a model on its own cluster | Works | Remote gateway `inference.local` → remote Ollama |
| Central Helix uses a model on a remote cluster | Works | Helix provider pointing at the remote engine |
| Remote agent uses central Helix's inference gateway | Works | Remote gateway `inference.local` → central IGW |
| Per-request routing between a central and a remote model | Works (random only) | Helix VirtualModel with the `nemo-switchyard` middleware |
| Remote agent traces reach central Helix | Works | Routable `gateway_url_override` + sandbox policy rule to Intake |

Lab topology: `local` (Rancher, central Helix, central Ollama) and `downstream-1`
(OpenShell gateway, Ollama). All kind nodes share one docker network, so NodePorts stand
in for real ingress.

```
                       local (management)                          downstream-1 (runtime)
 ┌─────────────────────────────────────────────┐        ┌──────────────────────────────────────┐
 │ Rancher + AIF operator + AIF UI              │        │ OpenShell gateway  (NodePort, mTLS)  │
 │ Helix API + core controller                  │──gRPC──▶   sandboxes: agents                  │
 │   executors: local-k8s, openshell,           │  mTLS  │                                      │
 │              openshell-<cluster>             │        │ inference.local route ─┐             │
 │   agents gateway  ──HTTPS + Host header──────┼────────▶ sandbox service URL    │             │
 │   IGW + VirtualModel (Switchyard) ◀──────────┼────────┼── (central models)  ◀──┤             │
 │   providers: central engine, remote engine ──┼────────▶ engine (Ollama/vLLM) ◀─┘ (local)     │
 │   Intake (traces)  ◀─────────────────────────┼────────┼── agent traces                       │
 └─────────────────────────────────────────────┘        └──────────────────────────────────────┘
```

## Decisions

| # | Decision | Rationale | Consequences |
|---|---|---|---|
| M1 | A runtime cluster is installed by its own **Agentic Runtime** Blueprint (OpenShell gateway, optional inference engine), not by enabling components of the central Blueprint | Components target the whole workload's clusters; per-component targeting would need an operator API change and makes one workload span two lifecycles | The spike used the central Blueprint with only `helm-chart` enabled. The product gets a dedicated Blueprint and one AIWorkload per runtime cluster |
| M2 | The inference engine is the **user's choice at install time**, per runtime cluster: Ollama (CPU), vLLM (GPU), or an existing Helix provider (no engine) | Ollama is the CPU path only; GPU clusters use vLLM or Helix providers | The runtime Blueprint carries the engine as optional components; the wizard defaults from the runtime cluster's GPU facts. Nothing assumes Ollama |
| M3 | Remote models are registered in central Helix as **providers** (AIF inference workloads), not as Helix-managed remote deployments | Helix model deployments use one global k8s executor and register `svc.cluster.local` URLs that central Helix cannot reach; platform jobs have no remote executor at all | Fine-tuning and evaluation jobs stay on the central cluster. GPU work on a runtime cluster is model serving only, until Helix supports remote job executors |
| M4 | Every remote gateway is reached over **TLS with mTLS**, never plaintext | Cross-cluster traffic leaves the cluster network | The gateway's server certificate must carry the external address; Helix holds a client certificate per runtime |
| M5 | Remote gateways authenticate Helix with **OIDC bearer tokens** in the product | The gateway's client certificate is shared with every sandbox pod, so mTLS cannot identify Helix as a user (`mtls_auth` is documented as unsafe on Kubernetes); Helix's OpenShell backend sends no token today | Needs a Helix patch (bearer token from a file or token exchange) and an IdP. The lab uses `allowUnauthenticatedUsers: true` with mTLS as a recorded exception |
| M6 | Each runtime gateway has its own **service routing domain** (`*.<cluster>.openshell.localhost`) | Helix maps a sandbox URL back to the executor that serves it by domain (patch 0004) | Set through the chart value `pkiInitJob.serverDnsNames` |
| M7 | Inference for remote agents is routed per runtime gateway, to either its local engine or a **central VirtualModel** | Both shapes were proven; the choice depends on data locality and hardware | The runtime install asks which; the central VirtualModel is where Switchyard runs |
| M8 | Switchyard runs **inside central Helix** as VirtualModel middleware | Helix already ships `nemo-switchyard`; no extra server, and traces and guardrails stay in one place | The bundled plugin offers only `random_routing` and `translate`. Smart routing (stage, classifier, composite) needs a newer vendored Switchyard or the standalone server; tracked as an open item |

## Component design

### Packaging (operator, Blueprints)

- **Agentic Runtime Blueprint** (new, SUSE): components `helm-chart` (OpenShell gateway,
  required), `ollama` (CPU, optional), `vllm` (GPU, optional). Values the operator or the
  wizard fills: service type and port, `pkiInitJob.serverIpAddresses` /
  `serverDnsNames` (external address and `*.<cluster>.openshell.localhost`), TLS on,
  user auth.
- **Central Blueprint** (Agentic Platform) gains per-runtime executor entries. Today they
  are written by hand into `platformConfig.deployments.executors`; the product generates
  them from the runtime workloads (below).
- **Certificates.** The gateway chart can mint its own PKI (spike) or use existing
  Secrets (`server.tls.certSecretName`, `clientCaSecretName`). The product lets the
  **operator** generate one CA per runtime, ship the server certificate and client CA to
  the runtime cluster as a Fleet Bundle (the `generatedSecrets` delivery path already
  exists), and keep the client certificate on the central cluster for Helix. That removes
  the manual Secret copy from the spike.
- **Addresses.** The operator has no read path into downstream clusters. The runtime
  workload's external address is known at install time (LoadBalancer/Ingress host or
  NodePort + node address the admin enters), so it is recorded on the AIWorkload
  (`status` or an annotation) and used to render the central executor entry.

### Helix changes (our arm64 build, upstream PRs)

| Change | State |
|---|---|
| 0004: agent chat to a remote OpenShell gateway (`service_endpoint`, `service_domain`) | Built (`-aif4`), live-verified, documented in `build/nemo-helix-arm64/BUILDING.md` |
| Core controller `extraVolumes` / `extraVolumeMounts` in the chart (client certificates) | Needed; the spike patched the live Deployment |
| OpenShell backend sends a bearer token (M5) | Needed for production |
| Agents choose an executor per deployment (a `cluster`/`executor` field) | Needed: agents choose only by mode (`docker_executor`), so today one runtime per mode |
| `gateway_url_override` per executor | Needed: it is global, so every sandbox posts traces to one URL; fine while that URL is reachable from all clusters |
| Smart Switchyard routing in the IGW plugin | Open (M8) |

### Network and security

- Lab: NodePorts on the shared docker network (gateway `30880`, Helix API `30808`,
  remote Ollama `31434`).
- Product: the runtime gateway behind a LoadBalancer or an Ingress with TLS passthrough;
  central Helix's IGW and Intake behind an authenticated ingress. Helix auth is off
  today, so exposing IGW/Intake beyond the cluster requires enabling Helix auth (OIDC)
  first. That is the main security dependency of the design.
- Sandbox egress stays default-deny. A remote agent's policy needs one rule to central
  Intake (POST `/apis/intake/v2/workspaces/*/ingest/**`) on the central address; model
  traffic goes through `inference.local` and needs no rule.
- Engines on runtime clusters (Ollama has no auth; vLLM supports an API key) must not be
  exposed without auth in the product; prefer routing remote agents to their local engine
  through the gateway, and expose an engine to central Helix only behind an authenticated
  ingress.

### Inference and Switchyard

- Per runtime gateway, `inference.local` points at the local engine (data stays on the
  cluster) or at a central VirtualModel.
- The central VirtualModel pools central and remote providers. Proven with
  `random_routing` (`strong` = remote 3B, `weak` = central 1.5B, 50/50, 6 requests split
  3/3).
- Pool configuration is built from whatever Helix models exist, whatever their engine
  (M2).

### UI

Decided 2026-10-05:

- **Runtimes page**, a new entry in the Agentic Platform menu next to Overview: one row
  per cluster with gateway health, engine and agent count, and an **Add runtime** action.
- **Add runtime is a guided form**, not the generic Blueprint wizard: pick a downstream
  cluster, then the engine (Ollama CPU, vLLM GPU, or an existing provider; defaulted
  from the cluster's GPU facts), exposure (address, port) and auth. It creates the
  runtime AIWorkload and wires central Helix (executor entry, certificates) in one step.
- **Routing page**, a separate page under Models & Evaluation for Switchyard routers:
  pick two or more models from any cluster and engine, a strategy (random today, smart
  later) and weights, and see live routing stats. A router appears as a model in
  Playground and in agent forms.

Also needed:

- Agents → Deploy: pick the runtime cluster (needs the Helix executor-selection change).
- Models: discover engines on every cluster, not only Helix's cluster (`models.ts` filters
  by cluster and builds `svc.cluster.local` URLs today); register remote providers with
  their external address.
- Router: create a Switchyard VirtualModel from two or more models.
- GPU gating reads the runtime cluster's facts, not Helix's cluster.

## Build phases

| Phase | Scope |
|---|---|
| MC1 | Agentic Runtime Blueprint + operator: runtime PKI generation and delivery, external address recorded on the workload. **Built 2026-10-05**: `examples/nemo-helix/blueprint-agentic-runtime.yaml`, Blueprint field `generatedTLS` (operator CA, server and client certificates, delivery gate), `examples/nemo-helix/openshell-runtime-config` (hook Job setting the gateway provider and route, image `build/openshell-cli`). Verified live on `downstream-2`: certificates delivered before the gateway, the chart's PKI job kept the operator CA, central Helix's client certificate created automatically, strict mTLS from central |
| MC2 | Central executor entries rendered from runtime workloads; chart patch for core controller volumes (**built**: patch 0005); patch 0004 upstream PR |
| MC3 | Helix agents: executor/cluster per deployment (**built**: patch 0006, image `-aif5`, verified live: deploy to `openshell-ds2` while the default stays `openshell-ds1`); per-executor trace URL |
| MC4 | UI: Agentic Runtimes page, deploy-to-cluster, cross-cluster model discovery, Switchyard router form |
| MC5 | Security: Helix OIDC, gateway OIDC + Helix bearer token, authenticated ingress for IGW/Intake |
| MC6 | Smart routing: newer Switchyard in the IGW plugin, or a standalone router component |

## Risks and open questions

- Helix is pre-1.0 and changes every few weeks; patches 0001–0004 must be carried or
  upstreamed.
- GHCR nightlies are pruned within days; the bundled Blueprint pin rots (see the
  single-cluster design, D3).
- The lab runs on a recorded auth exception (M5) and unauthenticated NodePorts.
- Remote Helix-managed deployments and jobs are not supported by Helix (M3).
- Latency: a remote agent's first call on a cold CPU model took over 100 s in the lab.
- GPU paths are only structurally verifiable on the simulated GPUs of `downstream-2`.

## Spike configuration (lab)

- Runtime: an AIWorkload of the Agentic Platform Blueprint on `downstream-1` with only the
  OpenShell component enabled, values `service.type: NodePort`, `service.nodePort: 30880`,
  `server.disableTls: false`, `server.auth.allowUnauthenticatedUsers: true` (M5 exception),
  `pkiInitJob.serverIpAddresses: [<node IPs>]`,
  `pkiInitJob.serverDnsNames: ["*.ds1.openshell.localhost"]`. Agent Sandbox v1.0.4
  installed on the runtime cluster first.
- Central Helix (componentValues): images `-aif4`; executor `openshell-ds1` with `tls`,
  `service_endpoint`, `service_domain` (example in `build/nemo-helix-arm64/BUILDING.md`);
  `agents.deployments.docker_executor: openshell-ds1`;
  `agents.deployments.gateway_url_override: http://<central node>:30808`; the gateway's
  client certificate Secret mounted via `api.extraVolumes` and a manual patch of the core
  controller.
- Models: Ollama on both clusters (CPU), Helix providers `ollama-central` and `ollama-ds1`,
  VirtualModel `mc-switchyard`; remote gateway providers for its local Ollama and for
  central Helix's IGW.
- Remote agent policy: one `helix_intake` rule to the central address.
