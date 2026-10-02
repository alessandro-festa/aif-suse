# helix-fabric-agent

The workload collection for NeMo Helix Fabric agents (`nemo-agents-spec-v1`)
running in OpenShell sandboxes. OpenShell no longer ships a community image
catalog, so the image, the sandbox policies and the build live here.

| Path | What |
|---|---|
| `Dockerfile` | The agent image: SLE BCI 16.0 sandbox base + a `/workspace/.venv` with the Fabric runtime and the deepagents, claude and codex harnesses, built from the pinned Helix commit |
| `build.sh` | Builds the image and kind-loads it (`./build.sh`), or pushes it (`./build.sh push`) |
| `policies/` | Pre-baked OpenShell sandbox policies; the UI bundles the same files |

## Compatibility

| helix-fabric-agent | Helix (nhx-api) | OpenShell gateway | Base image |
|---|---|---|---|
| `0.7.0-dev.bbcf1aa6` | `0.7.0-dev.bbcf1aa6-aif2` (patches 0001 + 0002, `../nemo-helix-arm64/`) | 0.0.116 | `openshell-bci/sandbox:17171cd9…` |

The image tag carries the Helix commit: the runtime inside the sandbox and the
nhx-api that deploys it must come from the same commit.

## Build

```bash
./build.sh            # image + kind load into $KIND_CLUSTER
./build.sh push       # only with the owner's OK: the image is private dev work
```

The build needs a nemo-helix checkout at `SRC` (default `~/work/nemo-helix`)
that contains `HELIX_COMMIT`. PyPI's `nemo-helix` is a placeholder, so the
workspace members are built into wheels from source; third-party packages are
pinned by Helix's `uv.lock`.

Helix uses the image for a Fabric agent deployed in `docker` mode (which runs
on OpenShell with patch 0001) when the deployment names it, or always when it
is `platformConfig.agents.deployments.default_image`.

## Sandbox policies

A Fabric agent gets a sandbox policy from `policy.yaml` in its `{agent}-ethos`
fileset (patch 0002). Without one, Helix generates the same default-deny policy
as `inference-only.yaml`.

| Policy | Allows |
|---|---|
| `inference-only.yaml` | Nothing beyond `https://inference.local`, which the supervisor brokers without a rule, and trace upload |
| `anthropic.yaml` | `api.anthropic.com:443` for the claude CLI and Python |
| `openai.yaml` | `api.openai.com:443` for the codex CLI and Python |
| `github-readonly.yaml` | GET/HEAD on `api.github.com` and `raw.githubusercontent.com` for curl and Python |
| `rancher.yaml` | `rancher.cattle-system:443` (the in-cluster Rancher Service) for Python, as a raw tunnel (`tls: skip`) with `allowed_ips` for private addresses |

Every policy also carries `helix_intake`: POST to `/apis/intake/v2/workspaces/*/ingest/**`
on `nemo-helix-api.nemo-helix.svc.cluster.local:8080`, so Fabric agents can upload
their traces. It needs the Blueprint's `agents.deployments.gateway_url_override`
set to that URL; the chart's short Service name doesn't resolve from the
`openshell` namespace.

Things to know when writing one:

- Each file is a complete policy. Helix adds `process` and `landlock` defaults
  if they're missing, but not the filesystem block.
- The proxy matches `binaries` against `/proc/<pid>/exe`, the resolved path. In
  this image the venv python is a symlink, so the rule names
  `/usr/bin/python3.13`, not `/workspace/.venv/bin/python3.13`.
- Leaving out `protocol` gives TCP passthrough, which needs no trust in the
  OpenShell CA. `protocol: rest` terminates TLS so that `access` presets
  (such as `read-only`) can filter methods.
- OpenShell 0.0.116 runs the agent as uid 1000, which is `supervisor` in this
  base image, whatever `run_as_user` says.
- `kubectl exec` into the sandbox pod bypasses the policy. To test egress, enter
  the agent's network namespace with
  `nsenter -t <agent pid> -n -- setpriv --reuid=1000 …` and set
  `HTTPS_PROXY=http://10.200.0.1:3128`.

Verified on kind (2026-10-01) with `github-readonly.yaml`:
- **Allowed:** a curl GET to `api.github.com`.
- **Blocked:** a POST (403), `example.com` and `api.openai.com`, and node to `api.github.com`.
- Chat through `inference.local` still worked.

Not built yet: Hermes (needs its own Python 3.12 venv and `ADAPTER_PYTHON`).
