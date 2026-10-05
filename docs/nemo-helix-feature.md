# NeMo Helix (Agentic Platform): developer guide

Developer guide for the **NeMo Helix** feature: NVIDIA NeMo Helix installed through
an AI Factory Blueprint, plus native Vue pages in the Rancher UI extension that
cover Helix Studio's capabilities through the Helix REST API. In the UI the nav
group is labelled **Agentic Platform**.

> Status: prototype on branch `nv-bp-comm`, developed and verified on an arm64
> kind + Rancher dev cluster with a CPU-only Helix (`0.7.0-dev.bbcf1aa6`, our
> arm64 build) and Ollama models. Nothing that needs a real GPU has run. NGC
> `nvidia/nemo-helix` 0.7.0 was not downloadable when this was written, so the
> bundled Blueprint uses the GHCR nightly chart and has not been installed live. This guide targets anyone
> maintaining the feature or preparing it for upstream merge.

Related documents:

| Document | What |
|---|---|
| [superpowers/specs/2026-09-30-nemo-helix-design.md](superpowers/specs/2026-09-30-nemo-helix-design.md) | Design decisions with rationale |
| [nemo-helix-operations.md](nemo-helix-operations.md) | Install, post-install steps, upgrade, uninstall, troubleshooting |
| [nemo-helix-prerequisites.md](nemo-helix-prerequisites.md) | Every component besides the Helix chart and where it should live |
| [nemo-helix-prerequisites-install.md](nemo-helix-prerequisites-install.md) | Step-by-step installs (Volcano, Kyverno, OpenSandbox, OpenShell) |
| [nemo-helix-ollama-integration.md](nemo-helix-ollama-integration.md) | An AIF Ollama as a Helix provider, and `inference.local` for sandboxes |
| [../build/nemo-helix-arm64/BUILDING.md](../build/nemo-helix-arm64/BUILDING.md) | arm64 Helix build, pin, patches 0001–0003 |
| [../build/helix-fabric-agent/BUILDING.md](../build/helix-fabric-agent/BUILDING.md) | Fabric agent image and sandbox policies |
| [../build/ollama-helix/README.md](../build/ollama-helix/README.md) | The Ollama wrapper image used by the Deployments page |

## 1. Architecture at a glance

```
Rancher UI (aif-ui extension, Vue 3)
 Agentic Platform ▸ Overview ─enable─► operator REST ─► AIWorkload (Blueprint with a nemo-helix component)
                  ▸ Models & Evaluation                     │
                  ▸ Data                                    ▼
                  ▸ Agents                       Fleet HelmOp per enabled component (fleet-local)
                  ▸ System                         ├─ nemo-helix chart      (ns nemo-helix)
        │                                          ├─ OpenShell gateway     (ns openshell, optional)
        │ services/helix/helix-client.ts           ├─ Volcano / Kyverno     (dev example only, optional)
        ▼                                          └─ OpenSandbox wrapper   (dev example only, optional)
 Rancher service proxy
 /k8s/clusters/<id>/api/v1/namespaces/<ns>/services/http:<svc>:8080/proxy/apis/<svc>/v2/workspaces/<ws>/...
        │
        ▼
 nemo-helix-api (FastAPI) ── jobs ──► k8s Jobs (nhx-tasks, CPU) / GPU task images
        │  Inference Gateway (IGW)
        ├──► providers: AIF Ollama, AIF vLLM/LiteLLM, any OpenAI-compatible URL
        └──► model deployments (vLLM / NIM / generic; "Ollama" = generic + aif-ollama-helix)

 Agents (docker mode, patch 0001) ──► OpenShell gateway ──► sandbox pod (helix-fabric-agent image)
        sandbox ── https://inference.local/v1 ──► gateway route ──► Helix IGW ──► provider
        sandbox ── POST /apis/intake/v2/workspaces/*/ingest/** ──► Helix Intake (traces)
```

- **Operator** installs Helix like any Blueprint. The changes for Helix are generic
  Blueprint fields (`defaultEnabled`, `generatedSecrets`, `vendor: none`), NGC pull
  secrets for `vendor: nvidia` components on custom repos, the bundled Blueprint,
  and Fleet robustness fixes. Its chart repositories are custom repos the admin
  adds in Settings ([prerequisites](nemo-helix-prerequisites.md#chart-repositories)).
- **UI** discovers Helix installs from AIWorkloads and calls Helix directly
  through the Rancher service proxy. There is no operator proxy, no Helix ingress
  and no new CRD. Helix auth is off; Rancher's `services/proxy` RBAC is the gate.
- **Agents** run in OpenShell sandboxes. Their LLM calls go to the gateway's
  `inference.local` route, which points at the Helix IGW; their traces go to Helix
  Intake.

## 2. Components & file map

**Operator (`operator/`)**

| File | Role |
|---|---|
| `api/v1alpha1/blueprint_types.go` | `BlueprintComponent.DefaultEnabled`, `GeneratedSecrets`, `ComponentVendorNone`; `EnabledFor(overrides)` resolves the enable rule |
| `internal/controller/aiworkload/generated_secrets.go` | Creates `generatedSecrets` once: master Secret `aif-gen-<workload>`, local copies, downstream Fleet Bundles `ai-gensecrets-…` |
| `internal/controller/aiworkload/blueprint.go` | Blueprint reconcile: grow-only `FleetBundleNames`, HelmOp apply with the `bundle-resync` nudge, `cleanupStaleHelmOps` label backfill by Patch |
| `internal/controller/aiworkload/keys.go` | `blueprintBundleName`, `mergeFleetBundleNames`, desired HelmOp keys |
| `internal/controller/aiworkload/bundle_resync_test.go`, `keys_test.go`, `generated_secrets_test.go`, `blueprint_component_values_test.go` | Tests for the above |
| `internal/api/aiworkload.go` | REST validator honours `defaultEnabled` |
| `internal/cluster/bundle_client.go` | Bundle client support for the generated-secret bundles |
| `ui/pkg/aif-ui/services/helix/runtimes.ts`, `runtime-install.ts`, `routing.ts` (+ tests) | Multi-cluster: runtime rows from workloads + Helix config, Add-runtime builders (runtime spec, executor merge, manual steps), Switchyard routers |
| `ui/pkg/aif-ui/pages/helix/HelixRuntimes.vue`, `HelixRuntimeAdd.vue`, `HelixRouting.vue` | Runtimes page, Add runtime form, Routing page ([lab runbook](nemo-helix-multicluster-lab.md#9-the-ui-agentic-platform-menu)) |
| `internal/controller/aiworkload/generated_tls.go` | `generatedTLS`: per-workload CA (master Secret `aif-tls-<workload>`), server and client certificates, delivery Bundles `ai-gentls-…`, readiness gate before the charts |
| `internal/controller/aiworkload/blueprint.go` (`injectorForComponent`) | A `vendor: nvidia` component keeps the NVIDIA injector (`ngc-api`, `ngc-secret`) on a custom repo |
| `internal/controller/settings/bundled_blueprints_test.go` | Bundled Blueprints may only use Settings-managed repos, plus the documented custom repos `nemo-helix-nightly` and `openshell` |

**Blueprints, examples, builds**

| Path | Role |
|---|---|
| `charts/aif-operator/files/blueprints/nvidia-nemo-helix-0-7-0.yaml` | Bundled Blueprint: Helix (GHCR nightly, `vendor: nvidia`) + OpenShell gateway (default off) |
| `charts/aif-operator/files/blueprints/suse-default.yaml` | Lists the `nvidia-nemo-helix` family |
| `examples/nemo-helix/blueprint-nemo-helix-arm64-dev.yaml` | arm64 dev Blueprint `nemo-helix-dev` 0.5.1: our images, RWO storage, agent values, Volcano/Kyverno/OpenSandbox/OpenShell (default off) |
| `examples/nemo-helix/opensandbox/` | Vendored OpenSandbox wrapper chart + README |
| `build/nemo-helix-arm64/` | arm64 build of `nhx-api`/`nhx-tasks` + chart, `values-arm64.yaml`, patches 0001–0003, `Dockerfile.patched` |
| `build/helix-fabric-agent/` | Fabric agent image for OpenShell sandboxes, `policies/*.yaml` |
| `build/ollama-helix/` | `aif-ollama-helix` image (Ollama behind Helix's `generic` engine) |

**UI services (`ui/pkg/aif-ui/services/helix/`)**, each with a test in `__tests__/`

| File | Role |
|---|---|
| `helix-client.ts` | Proxy base URL, `helixFetch`/`helixList`, error parsing (FastAPI `detail`, OpenAI `error.message`, plain text), job-template helper, SSE/NDJSON readers (fetch + ReadableStream) |
| `instances.ts` | Discovers installs from AIWorkloads whose component is `nemo-helix`; finds the API Service by label |
| `capabilities.ts` | Cluster facts (GPU allocatable, arch, StorageClasses), `/status`, `/cluster-info`, version check, enable preflight |
| `models.ts` | Providers (`buildProviderRequest`, `providerProblem`, `addProvider`), models, virtual models, secrets, `streamChat`/`streamChatAt`, `replyError`, AIF endpoint discovery |
| `deployments.ts` | Model deployments: engines, sources, `OLLAMA_IMAGE`, GGUF helpers, `previewDeploymentConfig`, `createModelDeployment`, Ollama provider registration |
| `customization.ts` | Fine-tuning jobs (Unsloth, Automodel), Hugging Face / GitHub model registration, dataset filesets |
| `evaluations.ts` | Model evaluation jobs, metric bundles, eval results, row scores |
| `guardrails.ts` | Guardrail configs CRUD, checks, guided form (`buildGuardrailConfig`), `guardrailConfigProblem` |
| `auditor.ts` | garak audit jobs, presets, probe scores, report downloads |
| `data-designer.ts` | Data Designer config builder, NDJSON preview, jobs, analysis |
| `anonymizer.ts` | Anonymizer spec, NDJSON preview, jobs |
| `safe-synthesizer.ts` | Safe Synthesizer jobs and summary (GPU-gated) |
| `files.ts` | Fileset refs, upload/download, CSV header |
| `dataset-handoff.ts` | Passes preview rows from Data Designer to an agent evaluation |
| `agents.ts` | Agent CRUD, `AGENT_HARNESSES`, Fabric form → `nemo-agents-spec-v1`, format-aware summary/details |
| `agent-sources.ts` | Create from folder upload, GitHub, sample, traces; clone; `{agent}-ethos` fileset claim/rollback |
| `agent-policies.ts` | OpenShell sandbox policy presets (copies of `build/helix-fabric-agent/policies/*.yaml`), custom rules, `helix_intake` rule |
| `agent-deployments.ts` | Agent deployments, modes, status badge, logs (tail + SSE), chat |
| `agent-environments.ts` | Environment-specs, compute-specs, environments |
| `agent-sessions.ts` | Chat sessions (`X-Nemo-Session-Id`) |
| `agent-evaluations.ts` | Agent evaluation jobs (`agent-evaluate/jobs`) and results |
| `agent-optimization.ts` | Optimize bundle, `run-strategy` job, study results (Preview) |
| `insights.ts` | Analysis config, runs, insights list (Preview) |
| `intake.ts` | Traces, spans, totals, span tree |
| `system.ts` | Filesets, platform jobs, secrets, workspaces and members |
| `samples/email-security-triage.ts`, `samples/rancher-troubleshooting.ts` | Bundled agent samples (NVIDIA Apache-2.0; SUSE-authored with a read-only Rancher MCP helper) |

**UI pages (`ui/pkg/aif-ui/pages/helix/`)**

| Page | Nav (sub-group) | Role |
|---|---|---|
| `HelixOverview.vue` | Overview | Enable CTA + preflight; instance status, version, services, GPUs |
| `HelixModels.vue` | Models & Evaluation | Providers, models, virtual models; add provider (incl. from an AIF workload) |
| `HelixDeployments.vue` | Models & Evaluation | Model deployments, guided form + "Advanced: edit the YAML" |
| `HelixPlayground.vue` | Models & Evaluation | Streaming chat with any workspace model |
| `HelixFineTuning.vue` | Models & Evaluation | Customization jobs (GPU-gated) |
| `HelixEvaluations.vue` | Models & Evaluation | Evaluation jobs and results |
| `HelixGuardrails.vue` | Models & Evaluation | Configs (guided form + YAML), check tester |
| `HelixAuditor.vue` | Models & Evaluation | garak audits and reports |
| `HelixObservability.vue` | Models & Evaluation | Intake traces and spans |
| `HelixDataDesigner.vue` | Data ("Synthetic Data") | Data Designer preview and jobs |
| `HelixAnonymizer.vue` | Data | Anonymizer preview and jobs |
| `HelixSafeSynthesizer.vue` | Data | Safe Synthesizer (GPU-gated) |
| `HelixAgents.vue` | Agents | Agent list and detail tabs (`?agent=&tab=`) |
| `HelixAgentEnvironments.vue` | Agents ("Environments") | Environment-specs, compute-specs, environments |
| `HelixFilesets.vue`, `HelixJobs.vue`, `HelixSecrets.vue`, `HelixWorkspaces.vue` | System | Platform resources |

**UI components, composables, config**

| File | Role |
|---|---|
| `components/helix/HelixContextBar.vue` | Instance and workspace picker; renders the page body only once an API is found, else a banner linking to Overview |
| `components/helix/agents/AgentCreatePanel.vue` | New agent: Form / Upload folder / GitHub / Sample / From traces |
| `components/helix/agents/AgentClonePanel.vue` | Clone with model swap (Fabric and NAT) |
| `components/helix/agents/AgentDeployments.vue` | Deploy dialog: mode, image, entrypoint, environment, revision, Refresh source |
| `components/helix/agents/AgentChat.vue`, `AgentLogs.vue` | Chat with sessions; live logs |
| `components/helix/agents/AgentEvaluations.vue`, `AgentOptimizations.vue`, `AgentInsights.vue` | Agent evaluation, optimization (Preview), insights (Preview) |
| `components/helix/agents/AgentDetails.vue` | Config and `policy.yaml` |
| `composables/useHelixInstance.ts`, `useHelixWorkspace.ts` | Module-scoped instance/workspace state shared by every page |
| `composables/useJobPolling.ts` | Job polling (5 s / 15 s, as Studio) |
| `config/suseai.ts` | `PAGE_TYPES.HELIX_*`, `NAV_WEIGHTS`, `NAV_GROUPS` (group `NeMo Helix` labelled "Agentic Platform", weight 25; sub-groups `NeMo Helix::helix-models|helix-data|helix-agents|helix-system`) |
| `routing.ts`, `product.ts` | Routes `/c/:cluster/<product>/helix/<page>`; `product.ts` passes `weight: NAV_WEIGHTS[name]` to `virtualType` |
| `utils/blueprint-customize.ts`, `pages/components/BlueprintInstallWizard.vue` | Wizard seeds component toggles from `defaultEnabled` (`isComponentEnabled`) |

## 3. Data model and naming

Helix owns all state. The UI stores nothing except module-scoped selections, which
do not survive a reload (`persistSave` is a repo-wide no-op).

REST shape: `/apis/<service>/v2/workspaces/<ws>/<collection>`, paged with `page`,
`page_size`, `sort`, `filter`, returning `{data, pagination}`. Every job kind shares
one template: `POST …/jobs`, `GET …/jobs/{name}` plus `/status`, `/logs`
(cursor-paged), `/results`, `/cancel`. Entities are referenced as `<ws>/<name>`.

Names the UI creates:

| Object | Name |
|---|---|
| Provider API key secret | `<provider>-api-key` |
| Deployment config / deployment | `<base>-config` / `<base>-deployment` (Studio's convention) |
| Ollama deployment provider / model entity | `<name>-ollama` / `<name>-latest` |
| Agent files fileset | `{agent}-ethos` (`agent.yaml`, `ETHOS.md`, `policy.yaml`, extra files) |
| Optimize bundle fileset | `{agent}-optimize-*` |
| Anonymizer inputs | fileset `anonymizer-inputs` |
| Operator: generated-secret master | `aif-gen-<workload>` in the AIWorkload namespace |
| Operator: HelmOp / Bundle | `<workload>-<chart>` in `fleet-local` (local target) |

## 4. Enable, discovery and capability gating

**Enable.** `HelixOverview.vue` lists every Blueprint family whose latest version
has a `nemo-helix` chart component, the bundled NVIDIA one first, and opens the
standard Blueprint install wizard for it. Optional components start unchecked
(`defaultEnabled: false`). The wizard sends a `FleetBundle` AIWorkload to the
operator REST API; a `kubectl apply`'d AIWorkload creates no HelmOps.

**Preflight** (`helixPreflight`): an amd64 node (NVIDIA images are amd64 only), a
ReadWriteMany StorageClass (or RWO on a single node), and `nvidia.com/gpu`
allocatable. All three are warnings, not blockers.

**Discovery** (`instances.ts`): any AIWorkload whose `componentStatus` names the
`nemo-helix` chart is an install. The API Service is found through the raw k8s API
with `app.kubernetes.io/component=nhx-api,app.kubernetes.io/instance=<release>`, so
a custom release name still resolves. With release `nemo-helix` the Service is
`nemo-helix-api`.

**Version check**: `/cluster-info` `platform_version` against `SUPPORTED_HELIX_MINOR`
(`0.7`). Source builds report `0.0.0` and are shown as "dev"; use `revision` to
identify them.

**Capability gating** is in-page, not in the nav (Rancher nav has no installed-state
gating):

- No instance found: `HelixContextBar` shows a banner linking to Overview instead of
  the page body.
- GPU pages (Fine-tuning, Safe Synthesizer, GPU engines on Deployments) are gated on
  `nvidia.com/gpu` allocatable read from Steve nodes. Helix reports no GPU capacity.
  Simulated GPUs fake both the allocatable and the `nvidia.com/gpu.product` label, so
  no check distinguishes them; the page shows allocatable and product.
- The Ollama engine on Deployments is allowed with 0 GPUs.

## 5. Capabilities

### Models, Providers, Playground

- Providers are OpenAI-compatible endpoints. Helix's controller turns their served
  models into model entities and virtual models, which the IGW routes chat to.
- "From an AI Factory workload" lists AIF inference workloads and fills in their
  in-cluster Service URL; `fetchServedModels` reads `/v1/models` through the Rancher
  proxy to build the `enabled_models` checklist.
- `addProvider` creates the `<name>-api-key` secret first, then the provider; if the
  provider POST fails it deletes the secret, so a retry under the same name works.
  `enabled_models` is sent only when the user narrowed the list.
- Playground streams `/apis/inference-gateway/v2/workspaces/<ws>/model/<entity>/-/v1/chat/completions`
  (SSE, `stream_options.include_usage`). The entity name in the path has no workspace
  prefix.
- `streamChatAt` (shared with agent chat) throws on error bodies (OpenAI `error`,
  FastAPI `detail`), on SSE error chunks, and on a reply with no text
  ("The model returned an empty response (finish_reason: …)"). Before this, agent
  errors such as "No VirtualModel" were swallowed silently.

### Deployments

- Mirrors Studio's new-deployment flow: a config (`engine`, `model_spec`,
  `executor_config{gpu, disk_size, image_name, image_tag}`, `model_entity_id`) and a
  deployment that references it. A 409 on the config means reuse (redeploy after
  delete). Delete removes the deployment (and the Ollama provider), not the config.
- Engines and sources (`SOURCES`): vLLM, NIM and custom image take Hugging Face,
  GitHub or a fileset-backed workspace model. Ollama takes a model reference
  (library, `hf.co/<repo>:<quant>`, OCI ref), a workspace model with a GGUF, or GitHub.
- **Ollama engine wrapper.** Helix has no Ollama engine; `generic` only sets args/env,
  fixes port 8000 and has no liveness probe. The UI's "Ollama" is `generic` plus the
  `aif-ollama-helix` image (`OLLAMA_IMAGE`), whose entrypoint loads the model on
  loopback first, then serves on :8000, so Ready means loaded. Env: `AIF_OLLAMA_MODEL`,
  `AIF_OLLAMA_GGUF`, `AIF_OLLAMA_NAME`. No PVC: a restart re-pulls.
- **Provider trick.** The auto-created deployment provider maps only a served id equal
  to `<ws>/<entity>`; Ollama always appends `:tag`, so nothing maps. On READY the UI
  creates an external provider `<name>-ollama` on the auto-provider's `host_url`; Helix
  autodiscovers `/v1/models` and creates `<name>-latest`, which the Playground link uses.
- An HF GGUF repo selected as a workspace model is translated to `hf.co/<repo>:<QUANT>`
  so only one file is pulled; a local/GitHub fileset is mounted at `/model-store`.
- **Advanced: edit the YAML** shows the exact config body (`previewDeploymentConfig`,
  no side effects: nothing is registered). `createModelDeployment` accepts the edited
  body as an override; its name is always the form's.

### Evaluations

- `evaluate` jobs with Studio's metric bundles (exact-match, F1, BLEU, ROUGE,
  string-check, LLM judge). The job pod calls the model and judge through the IGW's
  in-cluster URL. Datasets inline (JSON/JSONL) or a fileset; column mapping.
- Results: `eval-results` aggregates and the `row-scores` JSONL artifact; cursor logs.
- Not covered: `retrieve-eval`, Intake experiments/leaderboard.

### Guardrails

- NeMo Guardrails configs per workspace (system configs read-only, duplicate to edit)
  and an ad-hoc check tester (`/checks`).
- **New config** guided form: self-check input/output with editable policy prompts,
  general instructions, and output streaming chunk size; "Advanced: edit the YAML"
  for the rest. `guardrailConfigProblem` runs in both modes and catches what NeMo
  Guardrails only reports at check time (missing self-check prompt or its
  `{{ user_input }}`/`{{ bot_response }}` placeholder, `streaming` given as a boolean,
  a `$model=` flow without a matching `models` entry).
- Content safety and topic control need NemoGuard models and are YAML-only.
- 1B models answer "Yes" to everything as a self-check judge; use 3B or larger.

### Auditor

- garak probes against any workspace model through the IGW (target
  `nim.NVOpenAIChat` with `nhx_uri_spec.inference_gateway`). Config and target are
  inline, so no auditor entities are managed.
- Presets: Quick (`goodside.WhoIsRiley`, `dan.DAN_Jailbreak`, `lmrc.QuackMedicine`),
  categories, Full (`system/default`). Findings from the `report-jsonl` eval rows
  (attack success = (total − passed) / total). Downloads are listed from the job
  results; `report-hitlog-jsonl` exists only when something was flagged.
- `goodside.Tag` is excluded: garak's HTML report crashes on its Unicode tag
  characters and Helix marks the probe failed.
- CPU only; about 25 s per attempt on qwen2.5:1.5b.

### Fine-tuning

- Unsloth and Automodel jobs (RL/DPO/GRPO not covered). The base model must be a
  model entity with a fileset ("Add from Hugging Face" creates both). Datasets are
  `purpose: dataset` filesets or uploaded `training.jsonl` / `validation.jsonl`.
- GPU-gated. **Not run live.** Creating a model entity with a fileset also starts a
  `models-system` spec-analysis job on `nhx-customizer-tasks`, which is not built for
  arm64.

### Synthetic data, Anonymizer, Safe Synthesizer

- **Data Designer** ("Synthetic Data"): column builder and templates, NDJSON preview
  (at most 10 rows), jobs writing parquet plus an `analysis` profile. Preview rows can
  be handed to an agent evaluation (`dataset-handoff.ts`).
- **Anonymizer**: twelve model roles collapsed to a detector and one LLM. Without a
  GLiNER detector, a chat model as detector does not parse, but the validator and
  augmenter still find entities. Verified with qwen and "Only the types I choose"
  (about 8 labels).
- **Safe Synthesizer**: every job uses the GPU executor, even with synthesis off, so
  the whole page is GPU-gated. **Not run live.**

### Agents

Helix 0.7 agents are Fabric-first (`nemo-agents-spec-v1`). New agents are Fabric
only; existing NAT agents still list, deploy, chat and show details.

**Harnesses** (`AGENT_HARNESSES`): Deep Agents (any OpenAI-compatible model), Claude
Code (`ANTHROPIC_API_KEY`, `permission_mode: dontAsk`), Codex (`OPENAI_API_KEY`,
`sandbox: workspace-write`). Hermes is shown as unavailable: the image has no Hermes
runtime. Claude and Codex are **not live-tested**; their key reaches the sandbox as an
environment-spec secret, and the deploy dialog warns when the environment lacks it.

**Create sources**: guided form (model, instructions, MCP servers, blocked tools,
`runtime.max_turns`/`timeout_seconds`) with Advanced YAML; Upload folder; GitHub
(github-storage fileset); Sample (Email Security Triage, Rancher Troubleshooting);
From traces (**not verified live**); Clone with model swap. Files go to the
`{agent}-ethos` fileset; a failed create rolls back, an orphaned fileset offers
"Replace and create". Deleting an agent also deletes its ethos fileset (Helix does not).

**Sandbox policy per agent.** Patch 0002 adds an inline `policy` to the OpenShell
deployment config and makes a Fabric deploy move `policy.yaml` from the
`{agent}-ethos` fileset into it. An invalid policy fails the deployment. The UI
always writes `policy.yaml` on create (also for inference-only), so a stale file
cannot apply; if that write fails, the agent is deleted. Presets: inference-only,
anthropic, openai, github-readonly, rancher; plus custom rules (host, port, access,
binaries).

**Traces from sandboxes.** Two settings are both needed:

1. Every preset carries `helix_intake`: POST `/apis/intake/v2/workspaces/*/ingest/**`
   on `nemo-helix-api.nemo-helix.svc.cluster.local:8080`, `protocol: rest`,
   `allowed_ips` for private ranges. OpenShell wildcards match only the first DNS
   label, so the namespace `nemo-helix` is pinned. Helix's own `platform_egress` was
   rejected: it has no `allowed_ips` and grants full access to the whole API.
2. Blueprint value `platformConfig.agents.deployments.gateway_url_override` set to
   that URL. The chart hard-codes the short Service name into `NHX_BASE_URL`, which
   does not resolve from the `openshell` namespace; `platform.base_url` does not reach
   the sandbox.

Fabric telemetry is tri-state; only `telemetry.enabled: false` opts out.

**One model for every sandbox.** `inference.local` is a single gateway-wide route
(`openshell inference set --provider … --model …`). The gateway overrides the `model`
of every request, so the agent's `models.default.model` is ignored in sandboxes.

**Deploy**: modes from `/deployment-modes`; `docker` runs on OpenShell (patch 0001
plus `docker_executor: openshell`); `k8s` is a plain Deployment with no sandbox;
`subprocess` cannot chat in this setup (see limitations). Image, `use_image_entrypoint`,
environment ref, and `spec_revision` against the current revision with "Refresh source"
for GitHub agents. Without an image, `agents.deployments.default_image` (the
helix-fabric-agent image) is used.

**Environments page**: environment-specs (env vars, secret refs, MCP fulfilment),
compute-specs (CPU/memory), environments binding both. Helix has no update: replace
is delete + create. `model_provider_override` is not exposed (upstream writes a secret
ref into a field that names an env var).

**Detail tabs**: Deployments, Chat, Logs, Evaluations, Optimizations, Insights,
Details. Status badge: Healthy, Deploying, Deleting, Failed, No deployments.

**Logs**: tail plus SSE with `Last-Event-ID`. For OpenShell deployments this needs
patch 0003 (reads `/tmp/nemo-serve.log` in the sandbox; offsets are line numbers).

**Sessions**: `X-Nemo-Session-Id` carries the session id; sessions bind to the
deployment id. Within a session only the new message is sent; Helix stores no
transcript; idle expiry 30 min; chat on a closed session returns 409. Fabric
"streaming" delivers the whole answer as one chunk at the end.

**Evaluations tab**: `POST /apis/evaluator/v2/workspaces/<ws>/agent-evaluate/jobs`
with a generic agent target on the deployment's in-cluster chat route. Runs as a CPU
k8s Job. Result at `agent-eval-results/<job>`; per-task scores in the job fileset.

**Optimizations tab (Preview)**: `agent-optimization` `jobs/run-strategy` (strategy
`legacy`), an Optuna study over model settings. The job runs the agent in-process
(no sandbox), so the generated `models:` overlay points at the IGW's in-cluster
OpenAI URL. No progress while running; results are files under `optimizer_results`.
Works only for tool-less agents.

**Insights tab (Preview)**: per-agent analysis toggle and models, manual run, insights
list (resolve, delete). There is no delete API for the analysis config.

### Observability

Intake is push-based. The page lists traces (paged, agent filter), totals, and a trace
detail with I/O and a span tree. Verified with a 23-span trace from an OpenShell
sandbox agent.

### System pages

- **Filesets**: list, create local, browse, upload/download/delete files on local
  filesets; `job-fileset-*` hidden by default.
- **Jobs**: the platform jobs list across capabilities (`/apis/jobs/v2/…`), source and
  status filters, logs, cancel/delete, with a note that cancel can leave a stuck k8s Job.
- **Secrets**: list, update value/description, delete.
- **Workspaces**: create and list (Helix has no workspace delete), members with
  Viewer/Editor/Admin roles; an auth-off banner.

## 6. Helix API compatibility matrix

Pin: Helix `bbcf1aa6` (0.7.0 pre-release). "Live" means exercised against the dev
cluster with the UI's request bodies; "no" means built and unit-tested only.

| Endpoint (under `/apis/<svc>/v2/workspaces/<ws>` unless absolute) | Page | Live |
|---|---|---|
| `/status`, `/cluster-info`, `/health/ready` | Overview | yes |
| `models` `providers`, `models`, `virtual-models`; `secrets` | Models | yes |
| `inference-gateway` `model/{m}/-/v1/chat/completions` (SSE) | Playground | yes |
| `models` `deployment-configs`, `deployments`, engine `generic` + Ollama wrapper | Deployments | yes (CPU) |
| same, engines `vllm`, `nim` | Deployments | no (no real GPU) |
| Ollama GGUF from `/model-store` (local/GitHub fileset); GitHub filesets with LFS | Deployments | no |
| `customization` jobs (unsloth, automodel) | Fine-tuning | no |
| `files` filesets with `huggingface` storage + model entity | Fine-tuning, Deployments | yes |
| `evaluator` `evaluate/jobs`, `eval-results`, `results/row-scores/download` | Evaluations | yes |
| `guardrails` `configs`, `checks` | Guardrails | yes (guided form: config created and checked live via the API) |
| `auditor` jobs, report downloads | Auditor | yes |
| `data-designer` `preview` (NDJSON), jobs, `results/analysis/download` | Synthetic Data | yes |
| `anonymizer` `preview`, jobs, `entity-labels` | Anonymizer | yes (no GLiNER) |
| `safe-synthesizer` jobs | Safe Synthesizer | no |
| `agents` agents, deployments, `deployment-modes` | Agents | yes |
| `agents` `deployments/{d}/-/v1/chat/completions` | Agents (Chat) | yes |
| `agents` deployment logs + SSE (OpenShell, patch 0003) | Agents (Logs) | yes |
| `agents` sessions | Agents (Chat) | yes |
| `agents` environment-specs, compute-specs, environments | Environments | yes |
| claude / codex harnesses | Agents | no |
| agent from traces | Agents | no |
| `evaluator` `agent-evaluate/jobs`, `agent-eval-results/{job}` | Agents (Evaluations) | yes |
| `agent-optimization` `jobs/run-strategy` | Agents (Optimizations) | yes (tool-less agents) |
| `insights` analysis config, runs, insights | Agents (Insights) | toggle/resolve/delete yes; analyst findings no |
| `intake` traces, spans; `ingest` from sandboxes | Observability | yes |
| `files`, `jobs`, `secrets`, `entities` workspaces + members | System | quick user check only |
| `agent-hardener` | none | not built (blocked) |

## 7. Key decisions & rationale

Full list with consequences: [design spec](superpowers/specs/2026-09-30-nemo-helix-design.md).

- **Native pages, not Studio.** Studio is built for `/studio` and sends
  `frame-ancestors 'none'`; it cannot run under Rancher.
- **Rancher service proxy from the browser.** Works for local and downstream
  clusters; SSE was measured unbuffered; Rancher RBAC is the gate. No operator proxy.
- **Helix auth off, no ingress.** Helix is reachable only in-cluster and through the
  proxy until identity mapping is designed.
- **One Blueprint for CPU and GPU.** GPU capabilities are gated at runtime in the UI.
- **One Helix per cluster (prototype).** Lets cluster singletons (Volcano, Kyverno,
  OpenSandbox, OpenShell gateway) be Blueprint components; product moves them to
  catalogs.
- **Generic operator fields** (`defaultEnabled`, `generatedSecrets`, `vendor: none`)
  instead of Helix-specific code.
- **Operator-generated encryption key.** Fleet cannot run the chart's `lookup`-based
  upgrade guard; `generatedSecrets` plus `existingSecret` avoids it.
- **Fabric-first agents in OpenShell**, NAT dropped from create; packaging hidden.
- **Per-agent sandbox policy from the ethos fileset** (patch 0002), not per gateway.
- **Ollama via the generic engine + wrapper image**, not a Helix patch.
- **Hand-written TypeScript types.** OpenAPI type generation (P4) was deferred.

## 8. Constants to bump

| Where | Constant | Current |
|---|---|---|
| `ui/pkg/aif-ui/services/helix/deployments.ts` | `OLLAMA_IMAGE` | `docker.io/library/aif-ollama-helix:dev` (kind-loaded dev tag; needs a hosted image before release) |
| `ui/pkg/aif-ui/services/helix/capabilities.ts` | `SUPPORTED_HELIX_MINOR` | `0.7` |
| `ui/pkg/aif-ui/services/helix/agent-policies.ts` | `SANDBOX_POLICIES`, `HELIX_INTAKE` host | equal to `build/helix-fabric-agent/policies/*.yaml` (test-enforced); host pins namespace `nemo-helix` |
| `ui/pkg/aif-ui/services/helix/auditor.ts` | `QUICK_PROBES`, `PROBE_CATEGORIES` | without `goodside.Tag` |
| `ui/pkg/aif-ui/services/helix/samples/email-security-triage.ts` | `EMAIL_SECURITY_TRIAGE_YAML` | verbatim NVIDIA copy at the pin |
| `build/nemo-helix-arm64/build.sh`, `build/helix-fabric-agent/build.sh` | `HELIX_COMMIT`, `TAG` | `bbcf1aa6…`, `0.7.0-dev.bbcf1aa6` |
| `examples/nemo-helix/blueprint-nemo-helix-arm64-dev.yaml` | `api`/`core` image tag, `default_image`, `gateway_url_override` | `0.7.0-dev.bbcf1aa6-aif2`; patch 0003 (logs) needs the `-aif3` overlay |
| `charts/aif-operator/files/blueprints/nvidia-nemo-helix-0-7-0.yaml` | `nemo-helix` chart, OpenShell `helm-chart` | `0.7.0-nightly-20261003032759` (GHCR; nightlies are pruned within days), 0.0.116 |
| dev example | Volcano, Kyverno, OpenSandbox wrapper | 1.9.0, 3.8.2, 0.1.0 |
| `build/ollama-helix/Dockerfile` | `BASE` | AppCo `ollama:0.21.2-11.48`; dev loop `ollama/ollama:0.32.14` |
| `build/helix-fabric-agent/Dockerfile` | `BASE_IMAGE`, `UV_IMAGE` | OpenShell BCI sandbox base, uv 0.10.10 |

Pending: switch the product pin to NGC stable 0.7.x and run an amd64 validation with
NVIDIA's images (Phase 8).

## 9. Build, run, test

- **UI unit tests**: from `ui/`, `yarn test` (vitest). Service tests live in
  `ui/pkg/aif-ui/services/helix/__tests__/`.
- **UI build**: node 24, `yarn install --ignore-engines`. The installed UIPlugin
  blocks a Developer Load with the same version, so temporarily bump `version` in
  `ui/package.json` and `ui/pkg/aif-ui/package.json` (for example
  `2.3.0-helix.N`), run `yarn build-pkg aif-ui`, then `git checkout` both files.
  `yarn serve-pkgs` serves `http://127.0.0.1:4500/aif-ui-<ver>/aif-ui-<ver>.umd.min.js`;
  load it under Rancher → Extensions → Developer Load.
- **Operator**: `cd operator && make test`. For a dev image, `make docker-build IMG=…`
  and swap the image on the cluster.
- **arm64 Helix**: `build/nemo-helix-arm64/build.sh` (about 5 minutes on a 10-CPU VM),
  then the patched overlay; see its BUILDING.md. Agent image:
  `build/helix-fabric-agent/build.sh`. Ollama wrapper: `build/ollama-helix/README.md`.
- **Live checks**: port-forward `svc/nemo-helix-api 18080:8080` for direct API calls.
  `kubectl create --raw -f -` hangs on gateway chat; use curl through Rancher.
- **Playwright**: Helix selects bound to objects have the value `[object Object]`;
  select by index or label.

## 10. Known limitations

- **No real GPU tested**: vLLM/NIM deployments, Fine-tuning and Safe Synthesizer are
  unverified. On arm64, model entity spec analysis and customization need
  `nhx-customizer-tasks`, which is not built.
- **Unverified**: Ollama GGUF via the `/model-store` mount; GitHub filesets with LFS;
  agent from traces; Claude/Codex harnesses; Insights analyst findings; the bundled
  NGC Blueprint; System pages beyond a quick check; downstream generated-secret
  delivery (unit-tested only).
- **Agent Hardener blocked**: its CLI is on a private NVIDIA index, and the war-game
  needs a Docker-capable host. No page.
- **Fabric**: `execute` is never available (the deepagents adapter hard-codes a
  filesystem backend), so skills cannot run shell commands; `skills.paths` is broken
  (absolute paths are re-rooted under the virtual workspace). The Rancher sample
  therefore uses an MCP stdio helper. Blocked tools stay visible to the model.
- **Subprocess-mode chat broken**: the server runs in the core-controller pod but the
  API pod proxies chat to its own loopback. Use docker mode.
- **Sandbox model**: every sandboxed agent uses the gateway's `inference.local` route
  model. qwen2.5:1.5b often skips tool calls; qwen2.5 3B (GGUF Q4_K_M) works for the
  Rancher sample on CPU.
- **Optimize** works only for tool-less agents: in-process runs have no sandbox, so
  `${HTTPS_PROXY}` stays unexpanded and MCP adapters fail to start.
- **Insights** produced no findings on CPU models: tool and anomaly analysers need
  explicit failure signals in traces; ethos divergence needs `ethos` in the run
  request, which the UI does not send.
- Helix marks docker deployments failed after the sandbox main process dies (for
  example a node restart) and never restarts them; redeploy.
- Helix 0.7 has no update for agents or environments; NAT agents cannot change model
  except by clone.
- Studio's `platform_base_url` must be the browser-facing URL if Studio is used
  directly; the dev values assume a port-forward.
- The OpenShell gateway is plaintext and unauthenticated; the CoreDNS rewrite for
  `*.openshell.localhost` is a dev workaround (product: gateway wildcard domain).
- Selections (instance, workspace) do not survive a reload.
- Patches 0001–0003 are local; the product path is upstream PRs.
