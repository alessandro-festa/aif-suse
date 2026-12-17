# token-factory (Rancher UI extension, alpha)

Adds the **Factories** group to the SUSE AI Factory menu (between Blueprints and Workloads):

| Page | What the admin sees |
|---|---|
| Factories → Overview | Every Token Factory (AIWorkload of the `tf-factory` Blueprint): status (Deploying until Ready), endpoint, tenants, 30-day tokens and showback. **Create factory** (namespace, generated `tf-credentials`, `tf-tiers`, AIWorkload, optional semantic router). **Tokens per minute** live chart, foldable, folded by default |
| Factory (click a row) | Tenants (create with a one-time access code, new code, suspend/resume, delete, month-to-date vs cap, **Change tier**, **offerings & rates**), Usage (daily input/output tokens, by tenant, offering, key), API keys (revoke), Tiers (create, edit, delete tenant plans), Offerings (prices, source, unpublish, Router settings with router health, Engine settings for Dynamo), tenant **Capacity** (shared, or dedicated: own Dynamo instance, KAI queue, weight, node, preemptible, tenant-only offering), **Delete factory** (cascade) |
| Factories → Catalog | Apps-style cards. **Deployed** models (registered by `tf-engine-*` Blueprints or with *Register model*) show specs, which factories offer them and at what price, *Publish to factory* / *Unpublish*, and a curl snippet. **NGC catalog** cards show every NGC model NIM as a showcase (not deployable from here) |
| Factories → Tenants | All tenants across factories, filter "needs attention" (suspended, near or projected over cap) |
| Factories → Scheduling | Per cluster: GPU nodes (device plugin or DRA), Token Factory KAI queues with weights (edit UI queues, *New queue*), share of free GPUs, GPU workloads with queue, preemptible, node and why a pod waits (`services/scheduling.ts`) |

It does not replace aif-ui: it contributes pages to aif-ui's `suseai` product. In M3 the pages
move into aif-ui itself behind Settings → Modules (see aif-tf `docs/prd/PRD-05-tf-ui.md`).

## Data access
Factory data lives in each factory's LiteLLM. The UI calls it through Rancher's service proxy
(`/k8s/clusters/<cluster>/api/v1/namespaces/tf-<name>/services/http:litellm:4000/proxy/...`)
with the master key from Secret `tf-credentials`, read with the logged-in user's own RBAC
and kept in memory only. Users who cannot read that Secret see "No access". Tenants are
LiteLLM teams with `metadata.tf.tenant: true`, the same contract as aif-tf `tf-api` and the
tenant portal; access codes are stored as `sha256(upper(trim(code)))` only.

## Offerings and rates
- *Publish to factory* adds an offering to that factory's LiteLLM at runtime (`/model/new`, list prices per 1M
  tokens). *Unpublish* removes runtime offerings only; offerings from the `tf-factory` Blueprint values stay.
- *Register model* lists the services on port 8000 in a namespace, probes `/v1/models`, and creates the catalog
  ConfigMap (`token-factory.suse.com/catalog=platform`, `registered-by: ui`) next to the engine.
- A tenant's **allowlist** is its LiteLLM team `models` (enforced by the gateway); its **rate card** is
  `metadata.tf.rates`. Showback in this UI and in the tenant portal re-prices tokens with the rate card; LiteLLM's own
  spend stays at list price (aif-tf ADR-0007).

## Tiers
A tier is a tenant plan (aif-tf ADR-0008): RPM/TPM per key, monthly token cap, optional monthly budget. Tiers live per
factory in ConfigMap `tf-tiers` (`tiers.json`), the same file tf-api mounts. *Change tier* sets the tenant's default
tier, cap and LiteLLM team budget, and can push the tier's RPM/TPM onto the tenant's existing keys. *+ New tier* in
that dialog creates a tier without leaving it.

## NGC snapshot
`data/ngc-nim-models.json` is a snapshot of the public NGC catalog, model NIMs only (`nim/<team>/<model>`). Refresh:
```sh
node pkg/token-factory/scripts/ngc-snapshot.mjs > pkg/token-factory/data/ngc-nim-models.json
```
It uses the public, unauthenticated NGC search API. The JSON is loaded lazily when the Catalog opens.

## Run it (developer load, nothing installed in the cluster)
```sh
cd ui
yarn install --ignore-engines          # once; Node 26 trips an old engines check
yarn build-pkg token-factory
yarn serve-pkgs                        # serves http://localhost:4500/token-factory-0.1.0/token-factory-0.1.0.umd.min.js
```
In Rancher (SUSE AI Factory must already be installed):
1. Avatar → **Preferences** → *Advanced* → enable **Extension developer features**.
2. **Extensions** → ⋮ → **Developer load** → paste the URL above → **Load**.
   Leave *Persist extension by creating custom resource* unticked: the load then lasts for
   this browser tab only and nothing is written to the cluster.
3. Open **SUSE AI Factory** → **Factories**.

After a page refresh, load it again. Rebuild with `yarn build-pkg token-factory` and reload
to pick up changes.

## Test
```sh
yarn test pkg/token-factory       # access codes, proxy calls, usage, rate card, publish, register, NGC matching
yarn lint && yarn typecheck
```
