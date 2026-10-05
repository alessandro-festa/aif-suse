# NeMo Helix in SUSE AI Factory: design

**Date:** 2026-09-30 (agents alignment added 2026-10-01)
**Branch:** nv-bp-comm
**Status:** prototype. Developer guide: [docs/nemo-helix-feature.md](../../nemo-helix-feature.md).
Operations: [docs/nemo-helix-operations.md](../../nemo-helix-operations.md).

## Context

NVIDIA NeMo Helix is the successor to NeMo Microservices ("NeMo Platform"): one
FastAPI image (`nhx-api`) running the API and the controller, a Helm chart
`nemo-helix` with embedded Postgres and ClickHouse, a jobs backend that launches task
images as Kubernetes Jobs, and a web UI, Studio. The goal is to offer Helix as an AI
Factory capability:

- Helix appears in the catalog.
- The user enables it from a dedicated UI menu, which installs it through a Blueprint.
- Once it runs, the AIF UI grows native pages that cover Studio's capabilities by
  calling the Helix REST API.
- The work produces engineering documentation so a product team can absorb it.

Constraints found during research (Helix at commit `bbcf1aa6`, before 0.7.0):

- Published `nhx-api` images are amd64 only; the source builds for arm64. GPU task
  images are CUDA/x86.
- REST surface `/apis/<svc>/v2/workspaces/<ws>/…`, one job template for every job
  kind, SSE for chat and agent logs, NDJSON for Data Designer and Anonymizer previews.
- Nothing in Helix reports GPU capacity.
- The chart installs none of its prerequisites (RWX storage, GPU Operator, Volcano,
  Kyverno, OpenSandbox, OpenShell).
- Helix auth defaults to off.

## Locked decisions

| # | Decision | Rationale | Consequences |
|---|---|---|---|
| D1 | Studio capabilities are re-implemented as native Vue pages over the Helix REST API. No iframe, no link-out as primary UX | Studio is hard-wired to `/studio` at build time and sends `frame-ancestors 'none'`, so it cannot live under Rancher | Each capability is UI code to maintain against a pre-1.0 API that changes every few weeks. Request bodies mirror Studio's (e.g. evaluation metric bundles, deployment config naming) to stay on the wire contract |
| D2 | Operator (Go) changes are allowed | Some needs (default-off components, generated keys, vendor injection off) cannot be met by Blueprint values | Changes were kept generic Blueprint fields, usable by any Blueprint |
| D3 | Development chart source is the GHCR nightly; the product switches to NGC stable `nvidia/nemo-helix` once 0.7.0 ships | NGC 0.7.0 was not published (release notes date 2026-10-06) | Nightlies are pruned after a few days, so dev pins rot; resolved by D5. Revised 2026-10-05: NGC 0.7.0 returned 403 with a valid key, so the bundled Blueprint also uses the GHCR nightly (custom repo `nemo-helix-nightly`); the NGC switch and an amd64 validation remain open |
| D4 | One Blueprint for CPU and GPU clusters. The control plane is CPU-only; GPU-bound capabilities are detected and gated at runtime in the UI | Avoids parallel Blueprints that drift | The UI reads `nvidia.com/gpu` allocatable through Steve. Simulated GPUs fake both allocatable and product labels, so the gate cannot tell them apart; an admin override was deferred. No GPU node selector in job defaults, because `executor_defaults` applies to every job profile |
| D5 | Build the CPU images for arm64 locally from one pinned upstream commit, pushed to our own registry | Runs Helix on the arm64 kind + Rancher dev loop; immune to nightly pruning | Unofficial build, dev only, never in the product Blueprint. Local patches (0001–0003) ride on a thin overlay image |
| D6 | Volcano, Kyverno and OpenSandbox are components of the single Helix Blueprint, toggled per install through `componentValues[].enabled` | Simpler than separate prerequisite Blueprints with ordering | Needed `defaultEnabled` (otherwise every install pulls them in). No ordering between components: the Volcano pod webhooks were dropped from `enabled_admissions` to avoid a cluster-wide pod-creation window. Disabling a component leaves CRDs, namespace and runtime Secrets behind |
| D7 | One Helix deployment per cluster (prototype) | Makes bundling cluster singletons acceptable | The bundled Blueprint carries only Helix and the OpenShell gateway (default off), because bundled Blueprints may use only repos the operator also manages in air-gap (`TestBundledBlueprintChartReposAreSettingsManaged`). Volcano, Kyverno and OpenSandbox stay in the arm64 dev example. Product direction: prerequisites move to catalogs and Helix detects them ([prerequisites](../../nemo-helix-prerequisites.md)) |
| D8 | OpenSandbox chart source | Upstream git repo cannot be a Rancher ClusterRepo (symlinks; `file://` deps in the umbrella) | Revised: the controller and server charts are vendored in `examples/nemo-helix/opensandbox/` with one patch |

## Proposed decisions (accepted)

| # | Decision | Rationale | Consequences |
|---|---|---|---|
| P1 | Data path is the Rancher service proxy, called directly from the UI: `/k8s/clusters/<id>/api/v1/namespaces/<ns>/services/http:<svc>:8080/proxy/apis/…` | Works for local and downstream clusters; Rancher RBAC (`services/proxy`) is the access gate; the Token Factory work used the same proxy pattern | A spike measured `stream:true` chat through the proxy as incremental (42 chunks over 10 s, max gap under 1 s), so the operator-proxy fallback was not needed. Any user with proxy rights on the namespace reaches the whole Helix API |
| P2 | Helix auth stays disabled in v1; no ingress | Mapping Rancher identity to Helix needs its own design | Any in-cluster pod can call Helix. Documented; hardening (NetworkPolicy, OIDC with a `groups` claim) is open |
| P3 | Helix in the catalog: bundled family `nvidia-nemo-helix` in `suse-default.yaml`. Revised 2026-10-05: no `default-catalog.json` entry; `nemo-helix-nightly` and `openshell` are custom repos the admin adds in Settings, matching upstream's removal of built-in OpenShell repos | Same discovery path as other NVIDIA content; no fork-only built-in ClusterRepos | Public GHCR nightly chart; `vendor: nvidia` keeps the NGC secrets (`ngc-api`, `ngc-secret`) |
| P4 | TypeScript types generated from Helix's OpenAPI at the pin; runtime version check against `/cluster-info` | Catch API drift | Type generation deferred: types are hand-written in each service. The version check uses `platform_version`; source builds report `0.0.0` and are shown as "dev" |
| P5 | Agent Hardener and Auditor get native pages | Agent Hardener's Studio UI is a runtime React plugin; Auditor has no Studio page | Auditor built. Agent Hardener blocked: its CLI is on a private NVIDIA index and the war-game needs a Docker-capable host |

## Agents alignment with Helix 0.7 / NeMo Fabric (2026-10-01)

Helix 0.7 agents are Fabric-first: `nemo-agents-spec-v1` (harness, models,
instructions, skills, MCP servers, blocked tools, runtime limits, telemetry), with
agent files in a `{agent}-ethos` fileset. NAT is the legacy format. The decisions
below are D1–D4 of the alignment plan, prefixed `A-` to keep them apart from the
locked decisions above.

| # | Decision | Rationale | Consequences |
|---|---|---|---|
| A-D1 | Fabric runtime both ways: harness extras in the nhx-api image, then a Fabric agent image for docker-on-OpenShell | The live nhx-api had `nemo_fabric` but no harness | `build/helix-fabric-agent/` image on our SLE BCI sandbox base, tag tied to the Helix commit. Subprocess chat turned out unusable in this topology, so docker mode is the path |
| A-D2 | All four harnesses: deepagents, claude, codex, hermes | Match Helix's options | claude/codex need vendor keys as environment-spec secrets and an egress preset; not live-tested. Hermes needs its own Python 3.12 venv and is shown as unavailable |
| A-D3 | Packaging hidden from the UI | The `package` job needs Docker on the subprocess host; it cannot build in-cluster | Images are built outside the cluster |
| A-D4 | NAT dropped from create | Fabric is the current format | Existing NAT agents still list, deploy, chat and show details; clone with model swap works for both formats |

Follow-on decisions in the same work:

- **Per-agent sandbox policy** from `policy.yaml` in the ethos fileset (patch 0002),
  rather than one gateway-wide policy. The UI always writes the file on create so a
  stale one cannot apply.
- **Sample agents**: NVIDIA's Email Security Triage (Apache-2.0, verbatim) and a
  SUSE-authored read-only Rancher Troubleshooting assistant that uses an MCP stdio
  helper, because Fabric's `execute` and `skills.paths` do not work.
- **Traces from sandboxes** via a narrow `helix_intake` egress rule plus
  `gateway_url_override`, not Helix's `platform_egress`, which grants full API access
  and has no `allowed_ips`.
- **Optimizations and Insights shipped as Preview**: they work mechanically but gave
  limited results on CPU models.

## Other design choices

- **Ollama as a Deployments engine** uses Helix's `generic` engine with our wrapper
  image rather than a Helix patch. The auto-created provider cannot map Ollama's
  `:tag` model ids, so the UI registers an external provider on the same URL.
- **Fleet robustness**: `FleetBundleNames` is a grow-only union recomputed every
  reconcile, so upgrades that add components keep their HelmOps tracked; a Bundle that
  lost `spec.helm.version` is nudged with an annotation once per HelmOp generation.
- **Encryption key**: the Helix chart's lookup-based upgrade guard fails under Fleet's
  dry run; the operator generates the key (`generatedSecrets`) and the Blueprint sets
  `existingSecret`.

## Architecture

```
Rancher UI (aif-ui)                               Target cluster
 Agentic Platform ▸ Overview ─enable─► operator REST ─► AIWorkload (FleetBundle)
                                                      └─► Fleet HelmOps ─► nemo-helix, openshell, …
 helix-client.ts ──► Rancher service proxy ──► nemo-helix-api ──► jobs, IGW, Intake
 capabilities.ts ──► Steve nodes (nvidia.com/gpu, arch), /status, /cluster-info
 agents ──► docker mode (patch 0001) ──► OpenShell gateway ──► sandbox
             sandbox ─ inference.local ─► gateway route ─► Helix IGW
             sandbox ─ helix_intake ────► Helix Intake
```

Instance discovery reads AIWorkloads whose component is the `nemo-helix` chart and
finds the API Service by label. No new CRD.

## Out of scope

- Embedding or linking to Studio as the primary UX.
- Helix authentication and identity mapping (P2); Helix ingress.
- Agent Hardener (blocked) and agent packaging (A-D3).
- Execute-agent jobs (optional, not built).
- RL fine-tuning (DPO/GRPO), `retrieve-eval`, Intake experiments and leaderboard.
- Orchestrated prerequisite installation with readiness gates in the enable wizard
  (superseded by D6 component toggles; post-install checks deferred).
- External Postgres/ClickHouse/S3 knobs, air-gap image list, multiple Helix installs
  per cluster.
- Product hosting of the dev images (Ollama wrapper, Fabric agent image, arm64 Helix).
