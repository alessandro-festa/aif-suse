# Unreleased

## Registry and chart repository verification

AI Factory Settings now reports three separate results when you click **Test**:

- **Registry connection:** the configured registry responds. A successful login
  does not establish permission to read charts.
- **Chart access:** the operator tests a sample chart using the current form's
  endpoint, credentials and CA bundle. OCI sources are checked by reading a chart
  manifest; HTTPS Helm sources are checked by reading the index and checking a
  chart file's accessibility with a one-byte range request. The result names the
  chart and version tested.
- **Rancher repository:** the saved ClusterRepo has a downloaded index and current
  download status. Unsaved settings and reconciliation still in progress are
  identified separately.

For OCI sources, **Chart to test** can be changed to a chart present in your
repository. The default samples are `ollama` (Application Collection), `qdrant`
(SUSE Registry), and `aiq-aira` (a NVIDIA mirror). A missing sample is reported as
unavailable, not as proof of invalid credentials or a missing subscription.
Only the listed chart/version is checked; full chart downloads, other charts,
container images and cluster installation prerequisites are not verified.

An access denial from the public SUSE AI chart repository advises checking both
credentials and their SUSE AI subscription entitlement. Private mirror failures
advise checking mirror permissions and content. HTTP 401/403, missing content,
invalid indexes, TLS failures and timeouts have distinct explanations.

The Overview displays managed repository failures and links to Settings and the
native Rancher repository page. The Applications page keeps known catalog entries
for unavailable repositories visible, with installation disabled and a Settings
link. Healthy private mirrors continue to show only their discovered subset in
dynamic catalog mode. Direct wizard links also check repository readiness and
explain missing indexes instead of reporting `configmaps "" not found`.

### Repositories managed by AI Factory

AI Factory uses the stable ClusterRepo names `application-collection`,
`suse-ai-registry`, `nvidia`, and `nvidia-blueprints`. In connected mode, NVIDIA
team repositories from the bundled catalog are also created, including gated
repositories such as Run:ai. Public NVIDIA repositories are accessed anonymously;
classified gated repositories use the selected NGC credentials. An NGC key may
have access to some repositories and lack access to others.

An unavailable optional team repository does not establish that the NGC key is
invalid for every NVIDIA application. Review the individual source results.

With private endpoints configured, the same stable repository names point to
those mirrors. The test uses the configured path, credentials and private CA;
it does not fall back to the public source. NVIDIA mirror mode tests only the
mirror and preserves both NVIDIA aliases instead of testing public team sources.

**Test** is read-only. **Apply** saves form changes. **Refresh** explicitly asks
Rancher to retry a saved repository download; it cannot grant registry permissions.
After correcting credentials or mirror content, use Refresh and then Test again.
Deploy the matching operator and extension versions to enable direct chart checks.

## NVIDIA NeMo Helix Blueprint (preview)

A bundled Blueprint, **NVIDIA NeMo Helix** 0.7.0, installs the Helix platform
from NVIDIA's public GHCR nightly chart, with the optional OpenShell
gateway, which is off by default. It needs the NVIDIA credential and two custom
repositories added in Settings first: `nemo-helix-nightly` and `openshell`.
GHCR nightlies are pruned after a few days, so update the pinned chart version
before installing. See
[nemo-helix-prerequisites.md](../nemo-helix-prerequisites.md#chart-repositories)
for the repository table and the other manual prerequisites.

Blueprint components gained three generic fields:

- `defaultEnabled: false` marks a component as optional. The install wizard
  starts with it unchecked.
- `generatedSecrets` makes the operator generate a random value once and
  create it as a Secret before the chart installs. The value is kept across
  upgrades and reinstalls.
- `vendor: none` turns off credential injection for a component.

Blueprint components gained `generatedTLS`: the operator issues a CA, a server
certificate (fixed SANs plus addresses read from the component's values) and
client certificates before the chart installs. The server and in-cluster client
Secrets go to every target cluster; an external client certificate stays on the
management cluster as `<workload>-<externalClientSecretName>`. Charts are held
back until the certificates reach every downstream cluster. Secrets shipped to
downstream clusters no longer carry `app.kubernetes.io/managed-by`, which kept
their Fleet Bundles in the Modified state.

A Blueprint component with `vendor: nvidia` keeps its NGC pull secrets even when
its chart comes from a custom repository. Other custom-repository components
still get no operator-managed pull secrets.

### Agentic Platform pages (preview)

Once a NeMo Helix Blueprint is installed, the **Agentic Platform** menu calls
the Helix API through the Rancher service proxy. Helix authentication is off
and Helix has no ingress, so Rancher's service proxy permissions control
access. Pages:

- **Overview:** enable Helix from a Blueprint, with preflight checks for amd64
  nodes, shared storage and GPUs, and the instance's status and version.
- **Models & Evaluation:** Models (providers, models, virtual models),
  Deployments (vLLM, NIM, a custom image, or Ollama on CPU), Playground,
  Fine-tuning, Evaluations, Guardrails, Auditor and Observability.
- **Data:** Synthetic Data (Data Designer), Anonymizer and Safe Synthesizer.
- **Agents:** Agents (Fabric agents in OpenShell sandboxes, with per-agent
  sandbox policies, chat sessions, logs, evaluations, and Optimizations and
  Insights as Preview) and Environments.
- **System:** Filesets, Jobs, Secrets and Workspaces.

Fine-tuning, Safe Synthesizer and GPU model deployments need
`nvidia.com/gpu` capacity and stay disabled without it. They have not been
tested on real GPUs. Chat errors from a model or an agent are now shown
instead of an empty reply. The developer guide is
[nemo-helix-feature.md](../nemo-helix-feature.md), and operations are
covered in [nemo-helix-operations.md](../nemo-helix-operations.md).

### Fleet fixes

- An upgrade that adds a Blueprint component now tracks the new HelmOp, so
  it is removed with the workload. Earlier, the component list was recorded
  only on the first reconcile.
- When Fleet writes a Bundle without its chart version, Helm fails with
  *could not locate a version matching*. The operator now repairs this by
  annotating the HelmOp with `ai-factory.suse.com/bundle-resync`, at most
  once per HelmOp generation.
- Labelling existing HelmOps during stale-HelmOp cleanup now uses a patch,
  which the operator's RBAC allows. It used an update before.

## Blueprint partner icons and Partner source

Blueprints accept two new optional `spec` values:

- **`icon`:** a partner logo, shown next to the source badge on the Blueprints
  page. It never replaces the badge. Only `https://` URLs and base64 raster
  `data:` URIs (png, gif, jpeg, webp) are accepted, up to 16 KB. Plain `http://`
  and SVG are rejected. The UI also skips icons that point at IP addresses or
  internal names (such as `*.svc`, `*.local` or `metadata.google.internal`), and
  hides the logo if it fails to load. Air-gapped installs should use `data:` URIs.
- **`source: Partner`:** for blueprints published through the partner catalog.
  Like every `source` value, it is declared by the blueprint author and is not
  verified by the operator.

Editing a blueprint keeps its icon and source. Copying a blueprint creates a
Custom blueprint without an icon.

Updating a blueprint with an invalid spec now returns HTTP 422 instead of 500.

**Compatibility:** both fields need the Blueprint CRD shipped with this release,
which the chart applies on upgrade. aif-operator 2.2.0 rejects `source: Partner`,
so catalog authors must not use it until the minimum supported operator version
includes this change.
