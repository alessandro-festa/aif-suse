# Token Factory module (fork branch `token-factory`)

This branch adds the **SUSE Token Factory (NVIDIA)** module to SUSE AI Factory. Design, PRDs and milestones are in
the private repo **[alessandro-festa/aif-tf](https://github.com/alessandro-festa/aif-tf)** (`docs/`), which also
holds the module's Blueprints, charts and services.

## What changes on this branch
| Area | Change | PRD |
|---|---|---|
| `operator/api/v1alpha1/settings_types.go` | `spec.modules.tokenFactory` and `status.modules` | PRD-01 (TF-MS-001, 008) |
| `operator/api/v1alpha1/tokenfactory_types.go` | New namespaced `TokenFactory` CRD | PRD-02 (TF-FL-001, 002) |
| `operator/internal/controller/modules/` | Modules reconciler: Settings → AIWorkloads of the TF Blueprints | PRD-01 |
| `operator/internal/controller/tokenfactory/` | TokenFactory → AIWorkload (`tf-factory`), secrets, status | PRD-02 |
| `operator/internal/api/` | tokenfactories CRUD, tf-api proxy, capabilities flag, shared AIWorkload validation | PRD-01/02/05 |
| `charts/aif-operator/files/blueprints/tf-*.yaml` | Bundled TF Blueprints, synced from aif-tf releases | TF-MS-010 |
| `ui/pkg/aif-ui` | Settings → Modules panel; `NAV_GROUPS`; Token Factory pages | PRD-05 |

## Status (2026-12-15)
Shipped so far as the developer-loadable package `ui/pkg/token-factory` (see its README): Factories overview with
create factory and live metering, factory detail with tenants, tiers, usage, keys and offerings, Catalog, Tenants.
The operator rows above are M3 and not started; see aif-tf `docs/milestones.md`.

## Rules
- Never push to `SUSE/aif` (upstream). Push only to `origin` (the fork).
- Rebase onto `upstream/main` every week. Keep the changes generic (`spec.modules` is designed for more modules and
  vendor packs).
