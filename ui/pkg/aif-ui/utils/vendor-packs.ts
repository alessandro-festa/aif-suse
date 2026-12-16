/**
 * Vendor packs (SUSE Token Factory module): pure helpers behind
 * components/VendorPacks.vue.
 *
 * Data contract (see the Token Factory repo, packs/README.md):
 *  - every pack is a ConfigMap `tf-pack-<vendor>` in `aif-operator` on the local
 *    cluster; key `pack.yaml` holds the pack definition, every other key is a
 *    Blueprint / BlueprintCatalog manifest referenced by a component;
 *  - selections live in ConfigMap `token-factory-settings`, key `settings.json`.
 *
 * Nothing here knows a vendor by name: the UI renders whatever packs exist.
 */
import yaml from 'js-yaml';

export const PACK_NAMESPACE          = 'aif-operator';
export const PACK_CONFIGMAP_PREFIX   = 'tf-pack-';
export const PACK_LABEL              = 'token-factory.suse.com/pack';
export const PACK_FILE_KEY           = 'pack.yaml';
export const SETTINGS_CONFIGMAP_NAME = 'token-factory-settings';
export const SETTINGS_KEY            = 'settings.json';
export const PACK_MANAGED_LABEL      = 'token-factory.suse.com/pack-managed';
export const FIELD_MANAGER           = 'tf-vendor-packs';
export const BLUEPRINT_NAME_LABEL    = 'ai-factory.suse.com/blueprint-name';
export const BLUEPRINT_VERSION_LABEL = 'ai-factory.suse.com/blueprint-version';

export type PackMode = 'Off' | 'CatalogOnly' | 'Enabled';
export type ComponentKind = 'blueprint' | 'module' | 'catalog';
export type ComponentStatus = 'available' | 'preview' | 'planned';
export type HardwareState = 'detected' | 'notDetected' | 'unknown';

export interface PackComponent {
  id:               string;
  kind:             ComponentKind;
  label:            string;
  description:      string;
  status:           ComponentStatus;
  default:          boolean;
  requiresHardware: boolean;
  shared:           boolean;
  blueprints:       string[];
  docs?:            string;
}

export interface PackDetect {
  nodeLabels:  string[];
  allocatable: string[];
  draDrivers:  string[];
}

export interface Pack {
  vendor:        string;
  displayName:   string;
  description:   string;
  color:         string;
  order:         number;
  detect:        PackDetect;
  catalog?:      { id: string; label: string };
  components:    PackComponent[];
  /** ConfigMap data: every key, including the manifests. */
  files:         Record<string, string>;
  configMapName: string;
}

export interface PackSelection {
  mode:          PackMode;
  targetCluster: string;
  components:    string[];
}

export interface VendorPackSettings {
  version:    1;
  packs:      Record<string, PackSelection>;
  updatedAt?: string;
}

export interface K8sObject {
  apiVersion?: string;
  kind?:       string;
  metadata?:   { name?: string; namespace?: string; labels?: Record<string, string>; [k: string]: any };
  spec?:       any;
  [k: string]: any;
}

const MODES: PackMode[] = ['Off', 'CatalogOnly', 'Enabled'];
const KINDS: ComponentKind[] = ['blueprint', 'module', 'catalog'];
const STATUSES: ComponentStatus[] = ['available', 'preview', 'planned'];

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x).map(String) : [];
}

function str(v: unknown, def = ''): string {
  return typeof v === 'string' ? v : (v === undefined || v === null ? def : String(v));
}

/** Parse one `tf-pack-*` ConfigMap. Throws on a missing or malformed pack.yaml. */
export function parsePackConfigMap(cm: K8sObject): Pack {
  const name  = cm?.metadata?.name || '';
  const files: Record<string, string> = { ...(cm?.data || {}) };
  const raw   = files[PACK_FILE_KEY];

  if (!raw) throw new Error(`${ name }: no ${ PACK_FILE_KEY } key`);

  const doc = yaml.load(raw) as any;

  if (!doc || typeof doc !== 'object') throw new Error(`${ name }: ${ PACK_FILE_KEY } is not a mapping`);

  const vendor = str(doc.vendor) || name.replace(PACK_CONFIGMAP_PREFIX, '');
  const components: PackComponent[] = (Array.isArray(doc.components) ? doc.components : [])
    .filter((c: any) => c && typeof c.id === 'string' && c.id)
    .map((c: any) => ({
      id:               c.id,
      kind:             KINDS.includes(c.kind) ? c.kind : 'blueprint',
      label:            str(c.label, c.id) || c.id,
      description:      str(c.description),
      status:           STATUSES.includes(c.status) ? c.status : 'available',
      default:          c.default === true,
      requiresHardware: c.requiresHardware === true,
      shared:           c.shared === true,
      blueprints:       strList(c.blueprints),
      ...(typeof c.docs === 'string' && c.docs ? { docs: c.docs } : {}),
    }));

  return {
    vendor,
    displayName: str(doc.displayName, vendor) || vendor,
    description: str(doc.description),
    color:       str(doc.color),
    order:       Number.isFinite(Number(doc.order)) ? Number(doc.order) : Number.MAX_SAFE_INTEGER,
    detect:      {
      nodeLabels:  strList(doc.detect?.nodeLabels),
      allocatable: strList(doc.detect?.allocatable),
      draDrivers:  strList(doc.detect?.draDrivers),
    },
    ...(doc.catalog && typeof doc.catalog === 'object' ? { catalog: { id: str(doc.catalog.id), label: str(doc.catalog.label) } } : {}),
    components,
    files,
    configMapName: name,
  };
}

/** True for ConfigMaps that are vendor packs (name prefix or pack label). */
export function isPackConfigMap(cm: K8sObject): boolean {
  const name = cm?.metadata?.name || '';

  return name.startsWith(PACK_CONFIGMAP_PREFIX) || !!cm?.metadata?.labels?.[PACK_LABEL];
}

/** Parse every pack ConfigMap; malformed ones are reported, not fatal. Sorted by `order`, then vendor. */
export function parsePacks(configMaps: K8sObject[]): { packs: Pack[]; errors: string[] } {
  const packs: Pack[] = [];
  const errors: string[] = [];

  for (const cm of configMaps || []) {
    if (!isPackConfigMap(cm)) continue;
    try {
      packs.push(parsePackConfigMap(cm));
    } catch (e: any) {
      errors.push(e?.message || String(e));
    }
  }

  return { packs: sortPacks(packs), errors };
}

export function sortPacks(packs: Pack[]): Pack[] {
  return [...packs].sort((a, b) => (a.order - b.order) || a.vendor.localeCompare(b.vendor));
}

/** Ids of a pack's `default: true` components, planned ones excluded. */
export function defaultComponents(pack: Pack): string[] {
  return pack.components.filter((c) => c.default && c.status !== 'planned').map((c) => c.id);
}

/**
 * Settings used when `token-factory-settings` does not exist yet.
 *
 * No vendor is hard-coded: the pack with the lowest `order` is `Enabled` with
 * its `default: true` components and every other pack is `Off`. The packs are
 * published with the alpha's vendor first (lowest order), which keeps the
 * alpha behaviour ("NVIDIA is Enabled with its defaults") without naming it.
 */
export function defaultSettings(packs: Pack[], defaultCluster = ''): VendorPackSettings {
  const sorted = sortPacks(packs);
  const out: VendorPackSettings = { version: 1, packs: {} };

  sorted.forEach((p, i) => {
    out.packs[p.vendor] = {
      mode:          i === 0 ? 'Enabled' : 'Off',
      targetCluster: defaultCluster,
      components:    i === 0 ? defaultComponents(p) : [],
    };
  });

  return syncSharedComponents(out, packs);
}

/** Parse the `token-factory-settings` ConfigMap data; null when absent or unreadable. */
export function parseSettingsConfigMap(cm: K8sObject | null | undefined): VendorPackSettings | null {
  const raw = cm?.data?.[SETTINGS_KEY];

  if (!raw) return null;
  try {
    const doc = JSON.parse(raw);

    if (!doc || typeof doc !== 'object') return null;
    const packs: Record<string, PackSelection> = {};

    for (const [vendor, sel] of Object.entries<any>(doc.packs || {})) {
      packs[vendor] = {
        mode:          MODES.includes(sel?.mode) ? sel.mode : 'Off',
        targetCluster: str(sel?.targetCluster),
        components:    strList(sel?.components),
      };
    }

    return { version: 1, packs, ...(typeof doc.updatedAt === 'string' ? { updatedAt: doc.updatedAt } : {}) };
  } catch {
    return null;
  }
}

/**
 * The working selection for the UI: saved settings (or defaultSettings when
 * there are none), with an entry for every pack (a pack missing from the saved
 * settings is `Off`), the target cluster defaulted, and shared components
 * synced across packs.
 */
export function normaliseSettings(saved: VendorPackSettings | null, packs: Pack[], defaultCluster = ''): VendorPackSettings {
  if (!saved) return defaultSettings(packs, defaultCluster);

  const out: VendorPackSettings = { version: 1, packs: {}, ...(saved.updatedAt ? { updatedAt: saved.updatedAt } : {}) };

  for (const p of packs) {
    const sel = saved.packs[p.vendor];

    out.packs[p.vendor] = sel ? {
      mode:          sel.mode,
      targetCluster: sel.targetCluster || defaultCluster,
      components:    sel.components.filter((id) => p.components.some((c) => c.id === id)),
    } : { mode: 'Off', targetCluster: defaultCluster, components: [] };
  }

  return syncSharedComponents(out, packs);
}

/** Packs (vendors) that contain the component id. */
function packsWith(packs: Pack[], id: string): Pack[] {
  return packs.filter((p) => p.components.some((c) => c.id === id));
}

function isShared(packs: Pack[], id: string): boolean {
  return packs.some((p) => p.components.some((c) => c.id === id && c.shared));
}

/**
 * A shared component (same id in several packs) is one component: when it is
 * selected in any pack that is not `Off`, select it in every pack that has it.
 */
export function syncSharedComponents(settings: VendorPackSettings, packs: Pack[]): VendorPackSettings {
  const out: VendorPackSettings = { ...settings, packs: {} };

  for (const [v, sel] of Object.entries(settings.packs)) out.packs[v] = { ...sel, components: [...sel.components] };

  const sharedIds = new Set(packs.flatMap((p) => p.components.filter((c) => c.shared).map((c) => c.id)));

  for (const id of sharedIds) {
    const on = packsWith(packs, id).some((p) => out.packs[p.vendor] && out.packs[p.vendor].mode !== 'Off' && out.packs[p.vendor].components.includes(id));

    if (!on) continue;
    for (const p of packsWith(packs, id)) {
      const sel = out.packs[p.vendor];

      if (sel && !sel.components.includes(id)) sel.components.push(id);
    }
  }

  return out;
}

/**
 * Select or clear a component in a pack. A shared component changes in every
 * pack that has the same id.
 */
export function setComponentSelected(settings: VendorPackSettings, packs: Pack[], vendor: string, id: string, on: boolean): VendorPackSettings {
  const out: VendorPackSettings = { ...settings, packs: {} };

  for (const [v, sel] of Object.entries(settings.packs)) out.packs[v] = { ...sel, components: [...sel.components] };

  const targets = isShared(packs, id) ? packsWith(packs, id).map((p) => p.vendor) : [vendor];

  for (const v of targets) {
    const sel = out.packs[v] || (out.packs[v] = { mode: 'Off', targetCluster: '', components: [] });

    sel.components = on ? (sel.components.includes(id) ? sel.components : [...sel.components, id]) : sel.components.filter((x) => x !== id);
  }

  return out;
}

/**
 * Change a pack's mode. Switching a pack on that has none of its own
 * (non-shared) components selected selects its defaults; a shared component
 * already decided by another pack that is on keeps that pack's state.
 */
export function setPackMode(settings: VendorPackSettings, packs: Pack[], vendor: string, mode: PackMode): VendorPackSettings {
  const pack = packs.find((p) => p.vendor === vendor);
  const prev = settings.packs[vendor] || { mode: 'Off' as PackMode, targetCluster: '', components: [] };
  const next: PackSelection = { ...prev, mode, components: [...prev.components] };

  if (mode !== 'Off' && pack) {
    const own = pack.components.filter((c) => !c.shared && next.components.includes(c.id));

    if (!own.length) {
      const decidedElsewhere = (id: string) => packsWith(packs, id)
        .some((p) => p.vendor !== vendor && settings.packs[p.vendor] && settings.packs[p.vendor].mode !== 'Off');
      const shared = new Set(pack.components.filter((c) => c.shared).map((c) => c.id));

      for (const id of defaultComponents(pack)) {
        if (shared.has(id) && decidedElsewhere(id)) continue;
        if (!next.components.includes(id)) next.components.push(id);
      }
    }
  }

  return syncSharedComponents({ ...settings, packs: { ...settings.packs, [vendor]: next } }, packs);
}

/** Whether a selected component takes effect in its pack's mode (CatalogOnly: catalog components only). */
export function componentActive(comp: PackComponent, mode: PackMode): boolean {
  if (comp.status === 'planned' || mode === 'Off') return false;
  if (mode === 'CatalogOnly') return comp.kind === 'catalog';

  return true;
}

export interface DesiredFile {
  vendor:    string;
  component: string;
  file:      string;
}

/**
 * Apply rule 1: the union of the `blueprints` of selected `kind: blueprint`
 * components of `Enabled` packs (planned components never count). A file is
 * listed once even when a shared component brings it from several packs.
 */
export function desiredBlueprintFiles(packs: Pack[], settings: VendorPackSettings): DesiredFile[] {
  const out: DesiredFile[] = [];
  const seen = new Set<string>();

  for (const p of sortPacks(packs)) {
    const sel = settings.packs[p.vendor];

    if (!sel || sel.mode !== 'Enabled') continue;
    for (const c of p.components) {
      if (c.kind !== 'blueprint' || c.status === 'planned' || !sel.components.includes(c.id)) continue;
      for (const file of c.blueprints) {
        if (seen.has(file)) continue;
        seen.add(file);
        out.push({ vendor: p.vendor, component: c.id, file });
      }
    }
  }

  return out;
}

/** Blueprint and BlueprintCatalog documents of a (multi-document) YAML file. */
export function parseManifests(text: string): K8sObject[] {
  return (yaml.loadAll(text) as any[])
    .filter((d) => d && typeof d === 'object' && (d.kind === 'Blueprint' || d.kind === 'BlueprintCatalog') && d.metadata?.name);
}

export interface DesiredManifests {
  manifests: K8sObject[];
  errors:    string[];
}

/**
 * The manifests to server-side apply, read from the packs' ConfigMap keys and
 * labelled `token-factory.suse.com/pack-managed: "true"`. The same object from
 * two packs (shared component) is applied once.
 */
export function desiredManifests(packs: Pack[], settings: VendorPackSettings): DesiredManifests {
  const manifests: K8sObject[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();

  for (const d of desiredBlueprintFiles(packs, settings)) {
    const pack = packs.find((p) => p.vendor === d.vendor) as Pack;
    // A shared file may be published only in another pack's ConfigMap.
    const text = pack.files[d.file] ?? packs.map((p) => p.files[d.file]).find((t) => typeof t === 'string');

    if (typeof text !== 'string') {
      errors.push(`${ pack.configMapName }: component ${ d.component } references ${ d.file }, which is not in the pack`);
      continue;
    }

    let docs: K8sObject[];

    try {
      docs = parseManifests(text);
    } catch (e: any) {
      errors.push(`${ d.file }: ${ e?.message || e }`);
      continue;
    }
    if (!docs.length) errors.push(`${ d.file }: no Blueprint or BlueprintCatalog`);

    for (const doc of docs) {
      const key = `${ doc.kind }/${ doc.metadata?.name }`;

      if (seen.has(key)) continue;
      seen.add(key);
      manifests.push(withPackManagedLabel(doc));
    }
  }

  return { manifests, errors };
}

export function withPackManagedLabel(doc: K8sObject): K8sObject {
  const metadata = { ...(doc.metadata || {}) };

  metadata.labels = { ...(metadata.labels || {}), [PACK_MANAGED_LABEL]: 'true' };

  return { ...doc, metadata };
}

/** True when an AIWorkload's `spec.source.blueprint` points at the Blueprint
 *  (by object name, or by its blueprint-name label and, when both are set, version). */
export function workloadReferencesBlueprint(workload: K8sObject, blueprint: K8sObject): boolean {
  const ref = workload?.spec?.source?.blueprint;

  if (!ref?.name) return false;
  const objName = blueprint.metadata?.name;
  const bpName  = blueprint.metadata?.labels?.[BLUEPRINT_NAME_LABEL];
  const bpVer   = blueprint.metadata?.labels?.[BLUEPRINT_VERSION_LABEL] || blueprint.spec?.version;

  if (ref.name === objName) return true;
  if (!bpName || ref.name !== bpName) return false;

  return !ref.version || !bpVer || String(ref.version) === String(bpVer);
}

export interface PackInUse {
  blueprint: string;
  workloads: string[];
}

export interface ApplyPlan {
  apply:  K8sObject[];
  /** Pack-managed objects no longer desired. */
  remove: K8sObject[];
  /** Blueprints to remove that an AIWorkload still uses: refuse the whole Apply. */
  inUse:  PackInUse[];
}

/**
 * Apply rules 2 and 3. `existing` are the objects labelled pack-managed on the
 * cluster (Blueprints and BlueprintCatalogs); the label is the record of what an
 * earlier Apply registered, so any of them not desired now is removed, unless
 * an AIWorkload references a Blueprint among them.
 */
export function planApply(desired: K8sObject[], existing: K8sObject[], workloads: K8sObject[]): ApplyPlan {
  const desiredKeys = new Set(desired.map((d) => `${ d.kind }/${ d.metadata?.name }`));
  const remove = existing.filter((e) => e.metadata?.labels?.[PACK_MANAGED_LABEL] === 'true' && !desiredKeys.has(`${ e.kind }/${ e.metadata?.name }`));
  const inUse: PackInUse[] = [];

  for (const r of remove) {
    if (r.kind !== 'Blueprint') continue;
    const users = workloads.filter((w) => workloadReferencesBlueprint(w, r))
      .map((w) => (w.metadata?.namespace ? `${ w.metadata.namespace }/${ w.metadata?.name }` : String(w.metadata?.name)));

    if (users.length) inUse.push({ blueprint: String(r.metadata?.name), workloads: users });
  }

  return { apply: desired, remove, inUse };
}

/** "PackInUse: a is used by AIWorkload(s) ns/x; b is used by …" */
export function packInUseMessage(inUse: PackInUse[]): string {
  return `PackInUse: ${ inUse.map((u) => `${ u.blueprint } is used by AIWorkload(s) ${ u.workloads.join(', ') }`).join('; ') }`;
}

/** The `settings.json` value to write (apply rule 4). */
export function buildSettingsJson(settings: VendorPackSettings, packs: Pack[], now: Date = new Date()): string {
  const out: VendorPackSettings = { version: 1, packs: {}, updatedAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z') };

  for (const p of sortPacks(packs)) {
    const sel = settings.packs[p.vendor];

    if (!sel) continue;
    out.packs[p.vendor] = {
      mode:          sel.mode,
      targetCluster: sel.targetCluster || '',
      components:    p.components.filter((c) => sel.components.includes(c.id) && c.status !== 'planned').map((c) => c.id),
    };
  }

  return JSON.stringify(out, null, 2);
}

/** Positive Kubernetes quantity ("0", "", "0m" are not). */
function positiveQuantity(v: unknown): boolean {
  const n = parseFloat(String(v ?? ''));

  return Number.isFinite(n) && n > 0;
}

/** Whether a node matches `key=value` or `key` (presence). */
function nodeHasLabel(node: K8sObject, selector: string): boolean {
  const labels = node?.metadata?.labels || {};
  const eq = selector.indexOf('=');

  if (eq < 0) return selector in labels;

  return labels[selector.slice(0, eq)] === selector.slice(eq + 1);
}

/**
 * Hardware detection (any match = detected). `nodes` null = the nodes could not
 * be read: unknown. `slices` null = ResourceSlices could not be read; that only
 * matters (unknown) when the pack declares DRA drivers and nothing else matched.
 */
export function detectHardware(detect: PackDetect, nodes: K8sObject[] | null, slices: K8sObject[] | null): HardwareState {
  if (nodes === null) return 'unknown';

  const nodeMatch = nodes.some((n) => detect.nodeLabels.some((l) => nodeHasLabel(n, l)) ||
    detect.allocatable.some((k) => positiveQuantity(n?.status?.allocatable?.[k])));

  if (nodeMatch) return 'detected';
  if (detect.draDrivers.length) {
    if (slices === null) return 'unknown';
    if (slices.some((s) => detect.draDrivers.includes(s?.spec?.driver))) return 'detected';
  }

  return 'notDetected';
}

/** First cluster id that is not `local`, else the first, else ''. */
export function defaultTargetCluster(clusterIds: string[]): string {
  return clusterIds.find((id) => id !== 'local') || clusterIds[0] || '';
}
