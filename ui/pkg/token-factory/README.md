# token-factory (Rancher UI extension, alpha)

Adds the **Factories** group to the SUSE AI Factory menu (between Blueprints and Workloads):

| Page | What the admin sees |
|---|---|
| Factories → Overview | Every Token Factory (AIWorkload of the `tf-factory` Blueprint): status, endpoint, tenants, 30-day tokens and showback |
| Factory (click a row) | Tenants (create with a one-time access code, new code, suspend/resume, delete, month-to-date vs cap), Usage (daily input/output tokens, by tenant, offering, key), API keys (revoke), Offerings (prices, tiers) |
| Factories → Catalog | Apps-style cards for the engine models registered by `tf-engine-*` Blueprints, with a detail drawer: specs, which factories offer it and at what price, a curl snippet |
| Factories → Tenants | All tenants across factories, filter "needs attention" (suspended, near or projected over cap) |

It does not replace aif-ui: it contributes pages to aif-ui's `suseai` product. In M3 the pages
move into aif-ui itself behind Settings → Modules (see aif-tf `docs/prd/PRD-05-tf-ui.md`).

## Data access
Factory data lives in each factory's LiteLLM. The UI calls it through Rancher's service proxy
(`/k8s/clusters/<cluster>/api/v1/namespaces/tf-<name>/services/http:litellm:4000/proxy/...`)
with the master key from Secret `tf-credentials`, read with the logged-in user's own RBAC
and kept in memory only. Users who cannot read that Secret see "No access". Tenants are
LiteLLM teams with `metadata.tf.tenant: true`, the same contract as aif-tf `tf-api` and the
tenant portal; access codes are stored as `sha256(upper(trim(code)))` only.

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
yarn test pkg/token-factory       # access-code parity with tf-api, proxy calls, usage aggregation
yarn lint && yarn typecheck
```
