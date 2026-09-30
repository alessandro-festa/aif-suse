# aif-ollama-helix

The Ollama image the NeMo Helix Deployments page runs through Helix's `generic`
engine. Helix only sets container args and env, serves on port 8000 and marks
the pod Ready when the health path answers, so `entrypoint.sh` loads the model
on a loopback server first and only then serves on `0.0.0.0:8000`. Readiness
therefore means the model is loaded. The model is fetched again if the pod restarts.

| Env | Meaning |
|---|---|
| `AIF_OLLAMA_MODEL` | Ollama library name (`llama3.2:1b`), `hf.co/<repo>:<quant>`, or an OCI registry ref holding an Ollama model |
| `AIF_OLLAMA_GGUF` | A GGUF path under `/model-store`, where Helix mounts the model entity's fileset. `auto` picks the first one found |
| `AIF_OLLAMA_NAME` | The single model name served (`<name>:latest`). Helix turns it into the entity `<name>-latest` |

## Build

```sh
# product base (needs dp.apps.rancher.io credentials)
docker build -t <registry>/aif-ollama-helix:0.21.2 .
# local arm64 dev loop: upstream base, loaded straight into kind
docker build --build-arg BASE=ollama/ollama:0.32.14 -t aif-ollama-helix:dev .
kind load docker-image aif-ollama-helix:dev --name <cluster>
```
