# NeMo Helix multi-cluster: lab runbook

How the multi-cluster prototype was built and verified on the kind lab, step by
step, for engineers who reproduce or extend it. Design and decisions:
[superpowers/specs/2026-10-05-nemo-helix-multicluster-design.md](superpowers/specs/2026-10-05-nemo-helix-multicluster-design.md).
Single-cluster setup: [nemo-helix-operations.md](nemo-helix-operations.md).

Everything here is a lab: images and charts that are not published are loaded
into the kind clusters with `kind load`, and the steps the product will automate
are done by hand. Each manual step says what will replace it.

## 1. Topology and conventions

| Cluster | kubectl context | Rancher ID | Role | Node IPs (docker network) |
|---|---|---|---|---|
| `sims-datacenter` | `kind-sims-datacenter` | `local` | Rancher, AIF operator, central NeMo Helix (Agentic Platform), central Ollama | `10.89.0.2` |
| `downstream-1` | `kind-downstream-1` | `c-plfs6` | Runtime: OpenShell gateway, Ollama (CPU) | `10.89.0.3`, `10.89.0.5` |
| `downstream-2` | `kind-downstream-2` | `c-tqcr6` | Runtime: OpenShell gateway from the Agentic Runtime Blueprint (2 simulated GPUs) | `10.89.0.4`, `10.89.0.6` |

All kind nodes share one docker network, so a NodePort on any node is reachable
from every cluster. There is no LoadBalancer. Always pass `--context`.

Ports used: gateway `30880` on each runtime, central Helix API `30808`
(`nemo-helix-api-mc`), downstream-1 Ollama `31434` (`ollama-mc`).

Helix API from the Mac: port-forward through a loop, because every Helix
upgrade restarts the API pod and kills a plain port-forward:

```bash
while true; do kubectl --context kind-sims-datacenter -n nemo-helix port-forward svc/nemo-helix-api 18080:8080; sleep 2; done
```

## 2. Artifacts (built locally, not pushed)

| Artifact | Source | Load into |
|---|---|---|
| `ghcr.io/suse/aif-operator:dev-rc3-helix4` | `operator/` at `2c9b49f9` (cross-compiled, distroless; see the operator dev image notes in `docs/nemo-helix-operations.md`) | `sims-datacenter` |
| `ghcr.io/alessandro-festa/nemo-helix-arm64/nhx-api:0.7.0-dev.bbcf1aa6-aif5` | `build/nemo-helix-arm64` patches 0001–0006, `Dockerfile.patched` ([BUILDING.md](../build/nemo-helix-arm64/BUILDING.md)) | `sims-datacenter` |
| `ghcr.io/alessandro-festa/helix-fabric-agent:0.7.0-dev.bbcf1aa6` | `build/helix-fabric-agent` | every runtime cluster |
| `ghcr.io/alessandro-festa/openshell-cli:0.0.116` | `build/openshell-cli` | every runtime cluster |
| `examples/nemo-helix/openshell-runtime-config` chart | this repo | not served from a registry: rendered with `helm template` (step 6) |
| Helix chart with patch 0005 | `build.sh chart` | not deployed: the core controller is patched by hand (step 5) |

```bash
kind load docker-image <image> --name <kind-cluster>
```

## 3. Operator and CRDs

```bash
kubectl --context kind-sims-datacenter apply --server-side --force-conflicts -f charts/aif-operator/crds/
helm --kube-context kind-sims-datacenter upgrade aif-operator charts/aif-operator -n aif-operator \
  --reuse-values --set crds.manageWithJob=false \
  --set manager.image.tag=dev-rc3-helix4 --set manager.image.pullPolicy=Never
```

Chart repos are Settings custom repos ([nemo-helix-prerequisites.md](nemo-helix-prerequisites.md#chart-repositories)).

## 4. A runtime cluster

### 4.1 Prerequisites on the runtime cluster

```bash
gh release download v1.0.4 -R kubernetes-sigs/agent-sandbox -p sandbox.yaml
kubectl --context kind-downstream-2 apply --server-side -f sandbox.yaml
kind load docker-image ghcr.io/alessandro-festa/helix-fabric-agent:0.7.0-dev.bbcf1aa6 --name downstream-2
kind load docker-image ghcr.io/alessandro-festa/openshell-cli:0.0.116 --name downstream-2
```

### 4.2 Install the Agentic Runtime

```bash
kubectl --context kind-sims-datacenter apply -f examples/nemo-helix/blueprint-agentic-runtime.yaml
```

Create the runtime AIWorkload **in the central Helix namespace** (`nemo-helix`),
so the client certificate for Helix lands where Helix mounts it:

```yaml
apiVersion: ai-factory.suse.com/v1alpha1
kind: AIWorkload
metadata: {name: runtime-ds2, namespace: nemo-helix}
spec:
  displayName: Agentic runtime (downstream-2)
  deployStrategy: FleetBundle
  source: {sourceType: Blueprint, blueprint: {name: agentic-runtime, version: 0.1.0}}
  targetClusters: [c-tqcr6]
  targetNamespace: openshell
  componentValues:
  - {componentName: openshell-runtime-config, enabled: false}   # chart not in a registry: step 6
  - componentName: helm-chart
    values:
      server: {auth: {allowUnauthenticatedUsers: true}}          # lab exception, see 7.1
      pkiInitJob:
        serverIpAddresses: ["10.89.0.4", "10.89.0.6"]
        serverDnsNames: ["*.ds2.openshell.localhost"]          # the runtime's service domain
```

What to expect, in order:

1. Condition `WaitingForGeneratedTLS` while the `ai-gentls-runtime-ds2-c-tqcr6-openshell`
   Bundle is delivered (`kubectl get bundles -n fleet-default`).
2. The gateway HelmOp, then phase `Running`.
3. On the runtime cluster, `openshell-server-tls` and `openshell-client-tls` are
   signed by the operator CA (`O=SUSE AI Factory, CN=helm-chart-ca`), and
   `openshell-jwt-keys` was created by the chart's PKI job.
4. On the management cluster, `nemo-helix/runtime-ds2-openshell-client`
   (kubernetes.io/tls), owned by the AIWorkload.

Check the certificate and the cross-cluster mTLS path:

```bash
kubectl --context kind-downstream-2 -n openshell get secret openshell-server-tls \
  -o jsonpath='{.data.tls\.crt}' | base64 -d | openssl x509 -noout -issuer -ext subjectAltName
```

## 5. Wire the runtime into central Helix (manual today)

The product renders this from the runtime workloads (design MC2). Today, add it
to the central workload's `componentValues` for `nemo-helix`. The operator's
PATCH replaces the whole spec, and Helm replaces lists, so always send the full
executor list:

```yaml
api:
  image: {repository: ghcr.io/alessandro-festa/nemo-helix-arm64/nhx-api, tag: 0.7.0-dev.bbcf1aa6-aif5}
  extraVolumes:
  - {name: openshell-ds2-tls, secret: {secretName: runtime-ds2-openshell-client}}
  extraVolumeMounts:
  - {name: openshell-ds2-tls, mountPath: /etc/nhx/openshell-ds2, readOnly: true}
core:
  image: {repository: ghcr.io/alessandro-festa/nemo-helix-arm64/nhx-api, tag: 0.7.0-dev.bbcf1aa6-aif5}
platformConfig:
  agents:
    deployments:
      docker_executor: openshell            # default for deployments that name no executor
      gateway_url_override: http://10.89.0.2:30808   # routable from every runtime (traces)
  deployments:
    executors:
    - {name: local-k8s, backend: k8s, config: {default_namespace: nemo-helix}}
    - {name: openshell, backend: openshell, config: {gateway_endpoint: "http://openshell.openshell.svc.cluster.local:8080", serve_workdir: /sandbox}}
    - name: openshell-ds2
      backend: openshell
      config:
        gateway_endpoint: https://10.89.0.6:30880
        service_endpoint: https://10.89.0.6:30880        # patch 0004
        service_domain: ds2.openshell.localhost           # patch 0004
        serve_workdir: /sandbox
        tls:
          ca_cert_path: /etc/nhx/openshell-ds2/ca.crt
          client_cert_path: /etc/nhx/openshell-ds2/tls.crt
          client_key_path: /etc/nhx/openshell-ds2/tls.key
```

The core controller builds the executor registry too, and the deployed chart has
no volume hook (patch 0005 adds `core.controller.extraVolumes`). Patch it by
hand after every Helix upgrade:

```bash
kubectl --context kind-sims-datacenter -n nemo-helix patch deploy nemo-helix-core-controller --type=strategic -p \
 '{"spec":{"template":{"spec":{"volumes":[{"name":"openshell-ds2-tls","secret":{"secretName":"runtime-ds2-openshell-client"}}],
   "containers":[{"name":"nhx-core","volumeMounts":[{"name":"openshell-ds2-tls","mountPath":"/etc/nhx/openshell-ds2","readOnly":true}]}]}}}}'
```

Expose the central Helix API to the runtimes (traces, central inference). Helix
auth is off, so this is lab-only:

```yaml
# kubectl --context kind-sims-datacenter create -f -
apiVersion: v1
kind: Service
metadata: {name: nemo-helix-api-mc, namespace: nemo-helix}
spec:
  type: NodePort
  selector: {app.kubernetes.io/component: nhx-api, app.kubernetes.io/instance: nemo-helix, app.kubernetes.io/name: nemo-helix}
  ports: [{name: http, port: 8080, targetPort: 8080, nodePort: 30808}]
```

## 6. Inference route on the runtime gateway (manual today)

The `openshell-runtime-config` component does this when its chart is served
from a registry. Today, render the same Job and create it on the runtime cluster:

```bash
# remote agents use central Helix's Switchyard router:
helm template ds2-rtc examples/nemo-helix/openshell-runtime-config -n openshell \
  --set provider.name=helix-central \
  --set provider.config.OPENAI_BASE_URL=http://10.89.0.2:30808/apis/inference-gateway/v2/workspaces/default/openai/-/v1 \
  --set inference.model=default/mc-switchyard \
  | kubectl --context kind-downstream-2 -n openshell create -f -
# or a model on the runtime itself:
#   --set provider.name=ollama-local \
#   --set provider.config.OPENAI_BASE_URL=http://ollama.ollama.svc.cluster.local:11434/v1 \
#   --set inference.model=qwen2.5:1.5b
kubectl --context kind-downstream-2 -n openshell logs job/ds2-rtc-configure
```

Delete the Job before running it again. A sandboxed agent always uses the route's
model, whatever its own config says.

## 7. Models and Switchyard

- Engine on a runtime: an AIWorkload of a Blueprint with an Ollama (CPU) or vLLM
  (GPU) component targeting that cluster. Choose by hardware; the lab has no real
  GPU, so it uses Ollama.
- Central Helix providers (`POST /apis/models/v2/workspaces/default/providers`):
  `ollama-central` (`http://ollama.ollama.svc.cluster.local:11434`) and
  `ollama-ds1` (`http://10.89.0.5:31434`, `enabled_models: ["qwen2.5:3b"]`).
  Providers cannot be patched (405): delete and recreate.
- Router (`POST /apis/inference-gateway/v2/workspaces/default/virtual-models`):

```json
{"name": "mc-switchyard",
 "request_middleware": [{"name": "nemo-switchyard", "config_type": "random_routing",
   "config": {"strong": {"model": "default/qwen2-5-3b"}, "weak": {"model": "default/qwen2-5-1-5b"},
              "strong_probability": 0.5}}]}
```

  The response's `model` field names the model that answered. The bundled plugin
  supports only `random_routing` and `translate`.

### 7.1 Lab exceptions to remove for production

- `allowUnauthenticatedUsers: true` on runtime gateways: Helix sends no user
  token, and the gateway's client certificate is shared with sandbox pods.
  Production: gateway OIDC plus a Helix bearer-token patch (design M5).
- NodePorts without auth for the Helix API and Ollama.

## 8. Agents on a runtime

Create an agent whose sandbox policy allows trace upload to central Helix: put
`policy.yaml` in its `<agent>-ethos` fileset (patch 0002) with one rule:

```yaml
network_policies:
  helix_intake:
    name: helix-intake
    endpoints:
    - {host: 10.89.0.2, port: 30808, protocol: rest, enforcement: enforce,
       allowed_ips: [10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16],
       rules: [{allow: {method: POST, path: /apis/intake/v2/workspaces/*/ingest/**}}]}
    binaries: [{path: /usr/bin/python3.13}]
```

Deploy it to a runtime (patch 0006):

```bash
curl -X POST http://127.0.0.1:18080/apis/agents/v2/workspaces/default/deployments -H 'Content-Type: application/json' \
  -d '{"agent":"mc-ds1-trace","name":"mc-ds2-trace-os","deployment_mode":"docker","executor":"openshell-ds2"}'
```

Expect `running` with an endpoint under `ds2.openshell.localhost`, the sandbox pod
in `openshell` on the runtime cluster, chat through
`/deployments/<name>/-/v1/chat/completions`, and the trace in central
Observability. An unknown executor, or an executor with `subprocess`, is a 400.

## 9. The UI (Agentic Platform menu)

Build `helix.37` or later and load it with Developer Load
(`http://127.0.0.1:4500/aif-ui-<version>/aif-ui-<version>.umd.min.js`).

| Page | What it does | Code |
|---|---|---|
| **Runtimes** (next to Overview) | One row per cluster: state (Ready, Not connected, Installing, Failed, No runtime), gateway address and service domain, engine, the Helix executor that reaches it, agent count. Warns about the lab auth exception. | `pages/helix/HelixRuntimes.vue`, `services/helix/runtimes.ts` |
| **Add runtime** (from Runtimes) | Guided form: cluster (Agent Sandbox check, GPU facts), engine (Ollama CPU / vLLM GPU / none, defaulted from GPUs), model for agents (`inference.local`: the runtime's engine, a central model or router, or later), exposure (node addresses, NodePort, central Helix URL), auth (mTLS; lab exception with warning). Review shows the runtime workload, the new executor and the manual steps with their commands. Submit creates the runtime, waits for the gateway, then connects central Helix (full-spec update). `?connect=<workload>` only connects an existing runtime. | `pages/helix/HelixRuntimeAdd.vue`, `services/helix/runtime-install.ts` |
| **Routing** (Models & Evaluation) | Switchyard routers: create (two models from any cluster, share of requests), delete, and test (N requests, which model answered each). | `pages/helix/HelixRouting.vue`, `services/helix/routing.ts` |
| Runtimes → click a row | Detail panel: how Helix reaches the gateway (endpoint, domain, executor, client certificate, auth), the model its agents use (`inference.local` route recorded on the runtime, and where that model runs), the agents running there (configured model vs models really used, from traces), the Helix models served from that cluster. | `components/helix/runtimes/RuntimeDetail.vue`, `services/helix/placement.ts` |
| Agents | Columns **Configured model**, **Really used** (latest model in the agent's LLM spans, where it ran, a warning when it differs from the config) and **Runs on** (cluster of each deployment). | `pages/helix/HelixAgents.vue` |
| Agents → Deploy | **Run on**: platform default or any OpenShell executor (central or a runtime); the table shows the runtime each deployment runs on. | `components/helix/agents/AgentDeployments.vue` |
| Models | **Runs on** for providers, models and routers (a router spans its models' clusters). | `pages/helix/HelixModels.vue` |
| Models → Add provider | Engines on every cluster. A remote engine behind a NodePort gets `http://<node>:<nodePort>`; one behind a ClusterIP Service shows the `kubectl expose` command. | `pages/helix/HelixModels.vue`, `services/helix/models.ts` |

How "where" is decided (`services/helix/placement.ts`): a model runs where its
provider's endpoint is (an in-cluster Service is the Helix cluster; an IP belongs
to the cluster whose node has it); a deployment runs on the runtime of its
executor, else of its endpoint's domain; the model an agent really used is what
its LLM spans report, because a sandboxed agent uses the gateway's route and not
its config. A runtime's route is the one recorded in its
`openshell-runtime-config` component values (kept even when the component is
disabled and the route is applied by hand); the browser cannot ask a gateway.

What the UI cannot do yet, and the form lists as manual steps: install Agent
Sandbox, load the lab images, patch the core controller (patch 0005 not
deployed), set the gateway route while the route chart is not served.

## 10. Verified on 2026-10-05

| Check | Result |
|---|---|
| Certificates delivered before the gateway; gateway keeps the operator CA | yes (downstream-2) |
| Central client certificate created automatically; strict mTLS (Python 3.13) | yes |
| Agent deployed per executor; default unchanged | yes (`openshell-ds2` vs `openshell-ds1`) |
| Chat with a remote sandbox (patch 0004) | yes (downstream-1, downstream-2) |
| Remote agent on the runtime's own model | yes (downstream-1 Ollama) |
| Remote agent through central Switchyard | yes (both runtimes) |
| Traces from remote agents in central Intake | yes (15 and 32 spans) |

Latency on CPU: 50 s to 3.5 min per agent answer (cold models, shared CPUs).

## 11. Revert

1. Delete the agent deployments on runtimes, the agents `mc-*`, and the fileset `mc-ds1-trace-ethos`.
2. Delete AIWorkloads `runtime-ds2`, `openshell-ds1`, `ollama/ollama-ds1`. Their Bundles, the operator
   PKI master and the central client Secrets go with them.
3. Remove `componentValues` from `nemo-helix-local` (back to the Blueprint values) and undo the
   core-controller patch (a Helix upgrade resets it).
4. Delete Services `nemo-helix/nemo-helix-api-mc` and (downstream-1) `ollama/ollama-mc`, the Helix
   VirtualModel `mc-switchyard` and providers `ollama-central`, `ollama-ds1`.
5. Remove agent-sandbox from the runtimes if not needed.
