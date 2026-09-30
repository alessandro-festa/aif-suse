# Using an AI Factory Ollama as a NeMo Helix inference provider

Status: prototype (branch `nv-bp-comm`), verified on the arm64 kind dev
cluster with Helix `0.7.0-dev.bbcf1aa6` and Ollama chart 1.55.0.

NeMo Helix does not serve models on a CPU-only cluster. Evaluations,
guardrails and agents all call an inference endpoint. This page registers an
Ollama that AI Factory installed as a Helix **model provider**. Helix then
routes chat traffic to it through its Inference Gateway (IGW), so every
capability in the `default` workspace can use it.

```
Helix evaluator / guardrails / agents / Studio
        │
        ▼
Helix Inference Gateway  /apis/inference-gateway/v2/workspaces/default/...
        │   provider "aif-ollama"
        ▼
http://ollama.ollama.svc.cluster.local:11434   (Ollama, OpenAI-compatible /v1)
```

## 1. Install Ollama from AI Factory

Use the `simple-chatbot-with-rag` Blueprint (1.0.2) with only its `ollama`
component. Open WebUI is not needed: Helix is the client.

In the UI: **Blueprints → simple-chatbot-with-rag → Install**, target
namespace `ollama`, then disable `open-webui` and `open-webui-mcpo` and set the
Ollama values below.

Through the operator REST API, the equivalent body for
`POST /api/v1/namespaces/ollama/aiworkloads` is:

```yaml
metadata:
  name: ollama-helix
spec:
  displayName: Ollama for NeMo Helix
  source:
    sourceType: Blueprint
    blueprint: {name: simple-chatbot-with-rag, version: 1.0.2}
  targetNamespace: ollama
  targetClusters: [local]
  deployStrategy: FleetBundle
  componentValues:
    - componentName: open-webui
      enabled: false
    - componentName: open-webui-mcpo
      enabled: false
    - componentName: ollama
      values:
        ollama:
          models:
            pull: [llama3.2:1b, qwen2.5:1.5b]
            run: [qwen2.5:1.5b]
        persistentVolume: {enabled: true, size: 10Gi}
        resources:
          requests: {cpu: "2", memory: 3Gi}
          limits: {memory: 6Gi}
```

Create the `ollama` namespace first. An AIWorkload applied with `kubectl`
is not reconciled; create it through the UI or the REST API.

Wait until the model is present:

```bash
kubectl -n ollama rollout status deploy/ollama
kubectl -n ollama exec deploy/ollama -- ollama list     # expected: llama3.2:1b, qwen2.5:1.5b
```

The chart names its Service `ollama` (`fullnameOverride`), so the in-cluster
URL is `http://ollama.<namespace>.svc.cluster.local:11434`.

## 2. Register the provider in Helix

All calls below go to the Helix API Service (`<release>-nemo-helix-api:8080`).
Use either a port-forward:

```bash
kubectl -n <helix-ns> port-forward svc/nemo-helix-api 18080:8080
H=http://localhost:18080/apis
```

or the Rancher service proxy (no port-forward; Rancher RBAC applies):

```bash
H="https://<rancher>/k8s/clusters/<cluster-id>/api/v1/namespaces/<helix-ns>/services/http:nemo-helix-api:8080/proxy/apis"
# add: -H "Authorization: Bearer <rancher-api-token>"
```

Create the provider:

```bash
curl -s -X POST $H/models/v2/workspaces/default/providers \
  -H 'content-type: application/json' \
  -d '{
        "name": "aif-ollama",
        "host_url": "http://ollama.ollama.svc.cluster.local:11434",
        "enabled_models": ["llama3.2:1b", "qwen2.5:1.5b"],
        "description": "Ollama from the AI Factory simple-chatbot-with-rag Blueprint"
      }'
```

- `host_url` is the Ollama root, **without** `/v1`. Helix appends the
  OpenAI-compatible path itself.
- `enabled_models` uses Ollama's model names (`ollama list`).
- Ollama has no authentication, so no `api_key_secret_name` is needed.

## 3. Verify

```bash
# Provider reachable from Helix
curl -s $H/inference-gateway/v2/workspaces/default/provider/aif-ollama/ready
# {"ready":true,"provider":"default/aif-ollama",...}

# Status and the model entity Helix created for it
curl -s $H/models/v2/workspaces/default/providers/aif-ollama
# "status":"READY","served_models":[{"model_entity_id":"default/llama3-2-1b","served_model_name":"llama3.2:1b"}]
```

Helix creates one **model entity** per served model. The name is the Ollama
name made DNS-safe: `llama3.2:1b` becomes `llama3-2-1b`, and the entity
`default/llama3-2-1b`.

To add a model later, pull it in Ollama, then replace the provider's model
list. `PUT` replaces the whole provider, so repeat every field you want to
keep (models, description):

```bash
kubectl -n ollama exec deploy/ollama -- ollama pull qwen2.5:3b
curl -s -X PUT $H/models/v2/workspaces/default/providers/aif-ollama \
  -H 'content-type: application/json' \
  -d '{"host_url": "http://ollama.ollama.svc.cluster.local:11434",
       "enabled_models": ["llama3.2:1b", "qwen2.5:1.5b", "qwen2.5:3b"],
       "description": "Ollama from the AI Factory simple-chatbot-with-rag Blueprint"}'
```

## 4. Call the model

The IGW exposes three routes. All three were verified:

| Route | `model` in the body | Use it for |
|---|---|---|
| `…/workspaces/default/openai/-/v1/chat/completions` | `default/llama3-2-1b` | OpenAI clients; lists models at `…/openai/-/v1/models` |
| `…/workspaces/default/model/llama3-2-1b/-/v1/chat/completions` | anything (the path selects the model) | one fixed model |
| `…/workspaces/default/provider/aif-ollama/-/v1/chat/completions` | `llama3.2:1b` (the provider's own name) | bypassing entities, debugging |

```bash
curl -s $H/inference-gateway/v2/workspaces/default/openai/-/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"default/llama3-2-1b","messages":[{"role":"user","content":"Reply with OK."}]}'
```

`"stream": true` returns Server-Sent Events chunk by chunk.

In the `model/<name>` route, give the entity name without the workspace.
`model/default/llama3-2-1b` is rejected with `Invalid name`.

## 5. Use it from OpenShell agents (`inference.local`)

Agents that Helix deploys on the OpenShell backend call
`https://inference.local/v1`. The OpenShell gateway resolves that name to a
provider registered on the gateway. Point it at the Helix IGW, not at Ollama
directly, so agent traffic shows up in Helix like any other call:

```bash
kubectl -n openshell port-forward svc/openshell 18081:8080
export OPENSHELL_GATEWAY_ENDPOINT=http://127.0.0.1:18081

openshell provider create --name nemo-igw --type openai \
  --credential OPENAI_API_KEY=empty \
  --config OPENAI_BASE_URL=http://nemo-helix-api.<helix-ns>.svc.cluster.local:8080/apis/inference-gateway/v2/workspaces/default/openai/-/v1
openshell inference set --provider nemo-igw --model default/qwen2-5-1-5b
```

`inference set` checks the endpoint from inside the gateway pod and prints
it under *Validated Endpoints*. This only works with the plaintext gateway
used by the Helix dev Blueprint (`server.disableTls: true` and
`server.auth.allowUnauthenticatedUsers: true`). The chain is then agent →
OpenShell gateway → Helix IGW → Ollama.

The gateway **overrides the `model` of every `inference.local` request** with
the model set here. The `model_name` in the agent's config does not matter.
To switch every sandboxed agent to another model, run `inference set` again.
No redeploy is needed; the next request uses the new model.

## Caveats

- **Model size.** `llama3.2:1b` proves the wiring and answers chat, but it
  does not call tools in a NAT ReAct agent: it invents answers instead.
  `qwen2.5:1.5b` calls tools correctly and answers in about 25–30 s on CPU,
  which suits demos. `qwen2.5:3b` also works but takes about 50 s. Use larger
  models for realistic evaluations and as a guardrails or judge model.
- **No authentication.** Neither Ollama nor Helix (auth is off in the
  prototype) checks credentials. Any pod in the cluster can call both. Keep
  them off ingress. Add NetworkPolicies before sharing the cluster.
- **Cross-namespace traffic.** Helix calls Ollama from its API and job pods
  in the Helix namespace. If the Ollama namespace has a default-deny
  NetworkPolicy, allow ingress on 11434 from the Helix namespace.
- **CPU throughput.** Expect a few tokens per second per request on CPU.
  Evaluation jobs send many requests, so keep datasets small.
