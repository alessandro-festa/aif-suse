# NeMo Helix — local arm64 build (dev only)

NVIDIA publishes NeMo Helix images for **amd64 only**. To run Helix on the
arm64 (Apple silicon) kind + Rancher + AIF dev loop, we build the CPU images
ourselves from a pinned upstream commit. This is **never** the product path:
the product Blueprint uses NVIDIA's NGC artefacts unchanged.

## What gets built

| Artefact | Source | Notes |
|---|---|---|
| `nhx-api` | bake target `nhx-api-docker` | API, controller and job launcher (one image) |
| `nhx-tasks` | bake target `nhx-tasks-docker` | CPU task image launched by the jobs backend |
| chart `nemo-helix` | `k8s/helm` | upstream `version`/`appVersion` are `0.0.0`; we stamp both with `$TAG` |

GPU task images (automodel, unsloth, rl, customizer, safe-synthesizer) are
CUDA/x86 and are not built. Those capabilities are GPU-gated in the UI.
Optional CPU extras: `TARGETS="nhx-api-docker nhx-tasks-docker nhx-gym-tasks-docker nhx-auditor-tasks-docker"`.

## Pin

`HELIX_COMMIT=bbcf1aa611cfbc4ba086f95247f1a4502765ff77`: the last `main` commit
before nightly `0.7.0-nightly-20260930033829` was built (03:38Z, 2026-09-30).
It includes the 0.7 release-notes commit. The nightly images only carry the
nightly tag as their revision, so the pin is by timestamp, not by digest.

Default `TAG` is `0.7.0-dev.<first 8 chars of the pin>`. The chart defaults
every image tag (API, core, `platform.image_tag` for tasks) to
`.Chart.AppVersion`, so images and chart must share the same `$TAG`.

## Usage

```bash
./build.sh            # images + chart + kind load into sims-nvidia-e0d7
./build.sh push       # push images + OCI chart to ghcr.io/alessandro-festa/nemo-helix-arm64
```

## Installing from ghcr (private packages)

The ghcr packages are **private** for now. The cluster pulls them only
through the `ghcr-alessandro-festa` pull Secret that `values-arm64.yaml`
references; without the Secret, pods fail with `ImagePullBackOff`. Use a
dedicated classic PAT with **only `read:packages`**, never a broad `gh` token.

```bash
kubectl create namespace nemo-helix
read -rs GHCR_TOKEN   # paste the read:packages PAT; not echoed
kubectl -n nemo-helix create secret docker-registry ghcr-alessandro-festa \
  --docker-server=ghcr.io --docker-username=alessandro-festa \
  --docker-password="$GHCR_TOKEN"
unset GHCR_TOKEN

helm registry login ghcr.io -u alessandro-festa   # same PAT, for the chart pull
helm install nemo-helix oci://ghcr.io/alessandro-festa/nemo-helix-arm64/nemo-helix \
  --version <TAG> -n nemo-helix -f values-arm64.yaml --wait --timeout 20m
```

The Secret must exist in every namespace where Helix pods or job pods run;
by default that is only the release namespace. When Helix is installed
through an AIF Blueprint, Fleet needs the same credentials for the chart.
Pass them through a ClusterRepo auth Secret (`kubernetes.io/basic-auth` in
`cattle-system`, referenced by `spec.clientSecret`) and keep the pull Secret
in the target namespace. The ClusterRepo `url` must be the chart path,
`oci://ghcr.io/alessandro-festa/nemo-helix-arm64/nemo-helix`: ghcr cannot
list the org path, so Rancher never indexes it. Get the URL right the first
time. Rancher keeps the retry backoff of a failed repo per name, even
across delete and recreate, so a fixed repo under the same name can stay
unindexed for hours.

Build time on a 10-CPU Rancher Desktop VM: about 5 minutes, native arm64
with no QEMU. `nhx-api` is about 2.5 GB and `nhx-tasks` about 2.9 GB.

## Verified (2026-09-30, `kind-sims-nvidia-e0d7`)

- `/health/ready` returned 200. `/status` was `healthy` with all 21 services
  ready and none not-ready.
- `/cluster-info` reported `revision` = the pin.
- A `hello-world` job (`POST /apis/hello-world/v2/workspaces/default/jobs`)
  ran on `nhx-tasks:<TAG>` and completed.
- Private ghcr install: the release upgraded from the ghcr OCI chart, with the
  node image caches cleared. The API, controller and job pods resolved the
  private images through `ghcr-alessandro-festa`, and a second `hello-world`
  job completed.

## Traps

- **`docker buildx` missing under Rancher Desktop** when
  `~/.docker/cli-plugins/docker-buildx` still points at a removed Docker
  Desktop. `build.sh` calls `docker-buildx` directly (`~/.rd/bin`).
- **Upstream output is `type=image` with zstd**, which needs the containerd
  image store. `build.sh` overrides it with `--set '*.output=type=docker'`.
- **`ngc-api` Secret.** The chart defaults to `existingSecret: ngc-api` and
  expects that Secret to already exist. AIF's NVIDIA injector creates it; a
  plain `helm install` does not, and the API pod fails with
  `CreateContainerConfigError`. `values-arm64.yaml` sets `existingSecret: ""`
  so the chart creates the Secret from `ngcAPIKey`.
- **`/cluster-info` `platform_version` is `0.0.0`**: package metadata wins over
  `NHX_PLATFORM_VERSION`, and upstream CI stamps the version at release. Use
  `revision` for compatibility checks.
- **Studio `ERR_NETWORK` to `http://nemo-helix-api:8080`.** An empty
  `studio.platform_base_url` falls back to `platform.base_url` (the in-cluster
  Service), not to the browser's own host, despite the chart comment.
  `values-arm64.yaml` sets it to `http://localhost:18080` to match
  `kubectl port-forward svc/nemo-helix-api 18080:8080`. Change it if you
  reach Studio another way.
- **Single-node storage.** kind's `local-path` is RWO only, so the values
  set `core.storage.accessModes: [ReadWriteOnce]` and `size: 20Gi`.

## Patched overlay (`-aif5`)

`patches/` holds local changes to upstream Helix that the prototype needs.
Instead of a full rebuild, `Dockerfile.patched` copies the patched Python
files over the pinned `nhx-api` image:

```bash
cd ~/work/nemo-helix                     # checkout at HELIX_COMMIT
git apply <aif-suse>/build/nemo-helix-arm64/patches/*.patch
docker build -f <aif-suse>/build/nemo-helix-arm64/Dockerfile.patched \
  -t ghcr.io/alessandro-festa/nemo-helix-arm64/nhx-api:0.7.0-dev.bbcf1aa6-aif5 .
kind load docker-image ghcr.io/alessandro-festa/nemo-helix-arm64/nhx-api:0.7.0-dev.bbcf1aa6-aif5 \
  --name sims-datacenter
```

Then set `api.image.tag` and `core.image.tag` to the `-aif5` tag. Leave
`platformConfig.image_tag` alone: the task images are unpatched.

| Patch | Why |
|---|---|
| `0001-agents-docker-mode-on-openshell` | Studio's Agents page deploys only in `subprocess`, `docker` or `k8s` mode, and the agents plugin requires the executor backend to equal the mode. The patch lets `docker` mode run on an `openshell` executor, which starts the same image and config. With `platformConfig.agents.deployments.docker_executor: openshell`, a Studio "docker" deployment runs in an OpenShell sandbox. Product path: an upstream PR. |
| `0002-agents-sandbox-policy-from-ethos` | Helix accepts a per-deployment OpenShell policy only as a file path on the API host, and agent deployments never set one, so every agent sandbox gets the generated default-deny policy. The patch adds an inline `policy` to the deployment's `backendConfig.openshell`. It also makes a Fabric deploy move `policy.yaml` from the agent's `{agent}-ethos` fileset into that field instead of copying it into the sandbox. The platform egress rule is still injected, and an invalid policy fails the deployment. Pre-baked policies: `build/helix-fabric-agent/policies/`. Product path: an upstream PR. |
| `0003-agents-logs-from-openshell` | The agents logs API (`/deployments/{name}/logs` and `/logs/stream`) reads only the log files that `subprocess` deployments write on the API host, so Studio shows no logs for a deployment in an OpenShell sandbox. The patch adds `read_serve_log` to the OpenShell backend, which tails the sandbox's `/tmp/nemo-serve.log` by line. A container-mode deployment on an `openshell` executor is now read through it: `next_offset` and the stream's event ids are line numbers instead of byte offsets, and the stream polls every 2 s. Product path: an upstream PR. |
| `0004-agents-chat-to-remote-openshell-gateway` | Multi-cluster: an `openshell` executor may point at a gateway on another cluster (`gateway_endpoint: https://<node>:<nodeport>` plus `tls` client material), and Helix then creates sandboxes there. But the gateway hands out sandbox service URLs under its routing domain and internal port (`https://<sandbox>--http.openshell.localhost:8080/`), which resolve to Helix's own loopback, so chat fails. The patch adds `service_endpoint` and `service_domain` to the openshell executor config. When an agent endpoint's host ends in `.<service_domain>`, the agents gateway connects to `service_endpoint` instead, sends the sandbox host as the `Host` header, and uses the executor's CA and client certificate. Give each remote gateway its own domain with the chart value `pkiInitJob.serverDnsNames: ["*.<cluster>.openshell.localhost"]`. The OpenShell CA has no Authority Key Identifier, so the patch clears Python 3.13's `VERIFY_X509_STRICT`; the chain is still verified. Verified live 2026-10-05: chat from central Helix reached an agent sandbox on downstream-1. Product path: an upstream PR. |
| `0005-chart-core-controller-extra-volumes` | Chart only (`build.sh chart`). The core controller builds the deployments executor registry too, so a remote OpenShell executor's client certificate must be mounted there as well as in the API pod, but only `api.extraVolumes` existed. Adds `core.controller.extraVolumes` and `core.controller.extraVolumeMounts`. Product path: an upstream PR. |
| `0006-agents-executor-per-deployment` | Agents choose an executor only by mode (`agents.deployments.docker_executor` / `k8s_executor`), so one platform could reach one OpenShell gateway per mode. The patch adds an optional `executor` to `POST /apis/agents/v2/workspaces/{ws}/deployments` and stores it on the deployment. The API rejects an unknown executor, one whose backend does not serve the mode, and any executor for `subprocess`. Unset keeps the per-mode default. This is what lets the UI deploy an agent to a chosen cluster. Product path: an upstream PR. |

Adding a patched file means adding a matching `COPY` line to
`Dockerfile.patched`.

Tests: run upstream's unit tests inside the overlay image against the patched
checkout (the Docker VM cannot see the Mac's `/tmp`, so mount a directory under
`$HOME`):

```bash
docker run --rm -v "$PWD":/src -w /src --entrypoint sh <image> -c \
  '/app/.venv/bin/python -m ensurepip -q; /app/.venv/bin/python -m pip install -q pytest pytest-asyncio respx pytest-mock pytest-httpserver;
   /app/.venv/bin/python -m pytest -q -c /dev/null --confcutdir=plugins -o asyncio_mode=auto plugins/nemo-agents/tests/unit'
```

Six upstream tests in `plugins/nemo-agents/tests/unit` that read subprocess
deployment logs fail with patch 0003 applied (`test_logs_*`, 500 instead of
200). They fail the same way without 0006; the 0003 change to the logs API is
the cause.

Remote executor example (patch 0004). The client certificate files must be
mounted into both the API pod (`api.extraVolumes`) and the core controller,
whose chart has no volume hook yet:

```yaml
platformConfig:
  deployments:
    executors:
    - name: openshell-ds1
      backend: openshell
      config:
        gateway_endpoint: https://10.89.0.5:30880
        service_endpoint: https://10.89.0.5:30880
        service_domain: ds1.openshell.localhost
        serve_workdir: /sandbox
        tls:
          ca_cert_path: /etc/nhx/openshell-ds1/ca.crt
          client_cert_path: /etc/nhx/openshell-ds1/tls.crt
          client_key_path: /etc/nhx/openshell-ds1/tls.key
```

## Bumping

1. Change `HELIX_COMMIT` (and `TAG` if not using the default).
2. `./build.sh`, then `helm upgrade` with the new chart.
3. Regenerate the UI's Helix types at the same commit, then update the
   masterplan pin.
4. Re-apply `patches/` to the new commit. Drop any patch that has landed
   upstream, then rebuild the overlay.
