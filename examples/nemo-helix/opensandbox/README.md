# OpenSandbox chart for NeMo Helix (prototype)

`nemo-helix-opensandbox/` installs OpenSandbox (controller + server) configured
for NeMo Helix sandboxed Gym/GRPO, plus the glue objects that no upstream chart
provides. It is a component of the Helix dev Blueprint, one Helix per cluster
(see [docs/nemo-helix-prerequisites.md](../../../docs/nemo-helix-prerequisites.md)).

OpenShell cannot replace it. Helix's `sandboxed_gym` package only has the
`opensandbox`, `memory` (dev/test, no isolation) and `archive` backends, and
job pods talk to the server through the OpenSandbox SDK
(`OPEN_SANDBOX_DOMAIN` / `OPEN_SANDBOX_API_KEY`).

## Why a copy in this repo

Rancher refuses to index the upstream repository as a git ClusterRepo: it
contains symlinks (`symlink found at path …/server/CLAUDE.md`). The upstream
umbrella chart `opensandbox` is no help either: in git its dependencies are
`file://` paths. So the two charts are vendored here.

## Provenance

| Path | Source |
|---|---|
| `charts/opensandbox-controller/` (0.2.1) | `github.com/opensandbox-group/OpenSandbox`, tag `helm/opensandbox/0.2.2`, `kubernetes/charts/opensandbox-controller` |
| `charts/opensandbox-server/` (0.1.0) | same tag, `kubernetes/charts/opensandbox-server` |
| `templates/batchsandbox-template.yaml` | Helix `k8s/helm/examples/opensandbox/batchsandbox-template.yaml` (shared-kernel) |
| `values.yaml` subchart sections | Helix `k8s/helm/examples/opensandbox/*-values.yaml` |

Both vendored charts are Apache-2.0; the upstream `LICENSE` is kept in each.

**One local patch**, in `charts/opensandbox-server/templates/server.yaml`:
`configToml` goes through `tpl` (the ConfigMap body and the checksum
annotation), so its `[kubernetes] namespace` can follow
`global.nemoHelixNamespace`.

## What the wrapper adds

- `opensandbox-batchsandbox-template` ConfigMap, mounted by the server. The pull
  Secret name comes from `sandboxImagePullSecret` (default `ngc-secret`, the
  name AIF's NVIDIA injector creates) instead of the hard-coded
  `nvcrimagepullsecret`.
- The `opensandbox-server-api-key` Secret, in the release namespace **and** in
  the Helix namespace (job pods cannot read a Secret across namespaces). The
  key is random on first install. On later installs it is reused via `lookup`.
  A plain `helm template` has no cluster access, so it prints a new key every
  time; that is expected.

## Values

| Value | Default | Meaning |
|---|---|---|
| `global.nemoHelixNamespace` | `""` (required) | Helix release namespace. Rendering fails when empty |
| `apiKey.secretName` / `apiKey.key` | `opensandbox-server-api-key` / `api-key` | API-key Secret, created in both namespaces |
| `sandboxImagePullSecret` | `ngc-secret` | Pull Secret for sandbox pods; must exist in the Helix namespace |

Install into `opensandbox-system`. The Helix namespace must already exist,
otherwise the second Secret fails to apply (Fleet retries until it exists).

## Matching Helix values

```yaml
sandboxClusterCapable: true
opensandbox:
  domain: opensandbox-server.opensandbox-system.svc.cluster.local
  protocol: http
  apiKeySecret: opensandbox-server-api-key
  apiKeySecretKey: api-key
```

## Check it locally

```bash
helm lint nemo-helix-opensandbox --set global.nemoHelixNamespace=nemo-helix
helm template os nemo-helix-opensandbox -n opensandbox-system \
  --set global.nemoHelixNamespace=nemo-helix
```

## Updating to a new OpenSandbox release

1. Check out the new tag and replace both folders under `charts/` with the new
   `kubernetes/charts/*` (upstream `main` moved to `manifests/charts/` 1.1.x).
2. Re-apply the `tpl` patch to `server.yaml`, and bump `dependencies` in
   `Chart.yaml`.
3. Re-sync the image versions in `values.yaml` and the template ConfigMap with
   Helix's `k8s/helm/examples/opensandbox/`.
4. Bump the wrapper `version`, then lint and render as above. Make sure the
   folder contains no symlinks (`find . -type l`).
