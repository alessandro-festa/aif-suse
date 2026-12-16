// Vendor packs (ADR-0009, packs/README.md in aif-tf). Pack definitions are ConfigMaps tf-pack-<vendor> (key
// pack.yaml) and the selections are ConfigMap token-factory-settings (key settings.json), both in namespace
// aif-operator on the Rancher local cluster. The aif-ui Settings page writes them; this package only reads.
// Without them the package behaves as in the alpha: NVIDIA only.
import { load as yamlLoad } from 'js-yaml';

interface Dispatchable { dispatch(action: string, payload?: any): Promise<any>; }

export const PACKS_NAMESPACE = 'aif-operator';
export const PACK_CONFIGMAP_PREFIX = 'tf-pack-';
export const SETTINGS_CONFIGMAP = 'token-factory-settings';
export const VENDOR_LABEL = 'token-factory.suse.com/vendor';

export type PackMode = 'Off' | 'CatalogOnly' | 'Enabled';

/** Hardware detection on a cluster (pack.yaml `detect`): any match = the vendor's GPUs are present. */
export interface PackDetect {
  /** "key=value" (or "key" = label present) */
  nodeLabels:  string[];
  /** node status.allocatable keys */
  allocatable: string[];
  /** ResourceSlice spec.driver values */
  draDrivers:  string[];
}

export interface Pack {
  vendor:      string;
  displayName: string;
  color:       string;
  order:       number;
  /** Model catalog shown as cards in Catalog (the package ships the data for ngc and aim). */
  catalog:     { id: string; label: string } | null;
  detect:      PackDetect;
  mode:        PackMode;
}

export interface PackState {
  /** Every known pack, enabled or not, by order. */
  all:     Pack[];
  /** Packs whose mode is not Off. */
  enabled: Pack[];
  /** False when the pack ConfigMaps or the settings were missing and built-in defaults were used. */
  fromCluster: boolean;
}

export const VENDOR_FALLBACK_COLOR: Record<string, string> = { nvidia: '#76B900', amd: '#ED1C24' };
const NEUTRAL_COLOR = '#6C757D';

/** Built-in definitions, used when no tf-pack-* ConfigMap exists (alpha clusters). */
export const BUILTIN_PACKS: Omit<Pack, 'mode'>[] = [
  {
    vendor: 'nvidia', displayName: 'NVIDIA', color: VENDOR_FALLBACK_COLOR.nvidia, order: 1, catalog: { id: 'ngc', label: 'NVIDIA NGC catalog' },
    detect: { nodeLabels: ['nvidia.com/gpu.present=true', 'feature.node.kubernetes.io/pci-10de.present=true'], allocatable: ['nvidia.com/gpu'], draDrivers: ['gpu.nvidia.com'] },
  },
  {
    vendor: 'amd', displayName: 'AMD', color: VENDOR_FALLBACK_COLOR.amd, order: 2, catalog: { id: 'aim', label: 'AMD AIM catalog' },
    detect: { nodeLabels: ['feature.node.kubernetes.io/amd-gpu=true', 'feature.node.kubernetes.io/pci-1002.present=true'], allocatable: ['amd.com/gpu'], draDrivers: [] },
  },
];

const MODES: PackMode[] = ['Off', 'CatalogOnly', 'Enabled'];

/** Parses one pack.yaml; null when it is not a usable pack definition. */
export function parsePack(raw: unknown): Omit<Pack, 'mode'> | null {
  let p: any = raw;

  if (typeof raw === 'string') {
    try {
      p = yamlLoad(raw);
    } catch {
      return null;
    }
  }
  const vendor = typeof p?.vendor === 'string' ? p.vendor.trim().toLowerCase() : '';

  if (!/^[a-z0-9-]+$/.test(vendor)) return null;
  const builtin = BUILTIN_PACKS.find(b => b.vendor === vendor);
  const cat = p.catalog && typeof p.catalog.id === 'string' ? { id: p.catalog.id, label: String(p.catalog.label || p.catalog.id) } : (builtin?.catalog || null);

  const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()) : []);
  const detect: PackDetect = p.detect && typeof p.detect === 'object' ? { nodeLabels: strs(p.detect.nodeLabels), allocatable: strs(p.detect.allocatable), draDrivers: strs(p.detect.draDrivers) } : (builtin?.detect || { nodeLabels: [], allocatable: [], draDrivers: [] });

  return {
    vendor,
    detect,
    displayName: String(p.displayName || builtin?.displayName || vendor),
    color:       typeof p.color === 'string' && p.color ? p.color : (VENDOR_FALLBACK_COLOR[vendor] || NEUTRAL_COLOR),
    order:       Number.isFinite(Number(p.order)) ? Number(p.order) : 99,
    catalog:     cat,
  };
}

/**
 * Combines pack definitions and settings:
 *   - no pack ConfigMaps: the built-in NVIDIA and AMD definitions;
 *   - no settings: NVIDIA Enabled, every other pack Off (backwards compatible with the alpha);
 *   - settings: the stored mode; a pack missing from settings.packs is Off.
 */
export function resolvePacks(packConfigs: unknown[], settings: any | null): PackState {
  const defs = packConfigs.map(parsePack).filter(Boolean) as Omit<Pack, 'mode'>[];
  const base = defs.length ? defs : BUILTIN_PACKS;
  const stored = settings && typeof settings === 'object' && settings.packs && typeof settings.packs === 'object' ? settings.packs : null;
  const all = base.map((d) => {
    const m = stored?.[d.vendor]?.mode;
    const mode: PackMode = stored ? (MODES.includes(m) ? m : 'Off') : (d.vendor === 'nvidia' ? 'Enabled' : 'Off');

    return { ...d, mode };
  }).sort((a, b) => a.order - b.order || a.vendor.localeCompare(b.vendor));

  return { all, enabled: all.filter(p => p.mode !== 'Off'), fromCluster: !!defs.length && !!stored };
}

const cmBase = `/k8s/clusters/local/api/v1/namespaces/${ PACKS_NAMESPACE }/configmaps`;

/** Reads the packs from the local cluster. Missing ConfigMaps or no access fall back to NVIDIA-only. */
export async function loadPacks(store: Dispatchable): Promise<PackState> {
  const [list, settings] = await Promise.all([
    store.dispatch('rancher/request', { url: cmBase, timeout: 10000 }).catch(() => null),
    store.dispatch('rancher/request', { url: `${ cmBase }/${ SETTINGS_CONFIGMAP }`, timeout: 10000 }).catch(() => null),
  ]);
  const packs = (list?.items || [])
    .filter((cm: any) => (cm.metadata?.name || '').startsWith(PACK_CONFIGMAP_PREFIX) && cm.data?.['pack.yaml'])
    .map((cm: any) => cm.data['pack.yaml']);
  let parsed: any = null;

  try {
    parsed = settings?.data?.['settings.json'] ? JSON.parse(settings.data['settings.json']) : null;
  } catch {
    parsed = null;
  }

  return resolvePacks(packs, parsed);
}

// ---------- vendor of catalog entries ----------

const AMD_ENGINES = new Set(['aim-pool', 'aim', 'vllm-rocm', 'sglang-rocm', 'ollama-rocm']);
/** Vendor-neutral engines (shared components): no vendor badge, never flagged "pack off". */
export const NEUTRAL_ENGINES = new Set(['vllm-sr']);
const KNOWN_VENDORS = new Set(['nvidia', 'amd']);

/**
 * Accelerator vendor of a catalog entry: label token-factory.suse.com/vendor, then data.vendor when it names a
 * pack vendor (in alpha entries data.vendor holds the model publisher, e.g. "Z.ai", and is ignored), then the
 * accelerator field, then the engine. Default nvidia; '' for vendor-neutral engines (vLLM-SR).
 */
export function entryVendor(data: Record<string, string> = {}, labels: Record<string, string> = {}, packVendors: string[] = []): string {
  const known = new Set([...KNOWN_VENDORS, ...packVendors]);
  const label = (labels[VENDOR_LABEL] || '').trim().toLowerCase();

  if (label) return label;
  const v = (data.vendor || '').trim().toLowerCase();

  if (known.has(v)) return v;
  const acc = (data.accelerator || '').toLowerCase();

  if (/amd|instinct|radeon|epyc|rocm|mi\d{3}/.test(acc)) return 'amd';
  if (/nvidia|cuda|gb\d+|h\d{3}|b\d{3}|a100|l40/.test(acc)) return 'nvidia';
  const engine = (data.engine || '').toLowerCase();

  if (AMD_ENGINES.has(engine)) return 'amd';
  if (NEUTRAL_ENGINES.has(engine)) return '';

  return 'nvidia';
}

export interface VendorBadge { vendor: string; label: string; color: string; mode: PackMode | null; off: boolean }

/** Badge for a vendor id: colour and name from its pack, else the built-in fallback. Null for ''. */
export function vendorBadge(vendor: string, state?: PackState | null): VendorBadge | null {
  if (!vendor) return null;
  const pack = state?.all.find(p => p.vendor === vendor);
  const builtin = BUILTIN_PACKS.find(b => b.vendor === vendor);

  return {
    vendor,
    label: pack?.displayName || builtin?.displayName || vendor.toUpperCase(),
    color: pack?.color || VENDOR_FALLBACK_COLOR[vendor] || NEUTRAL_COLOR,
    mode:  pack?.mode || null,
    off:   !!state && (pack ? pack.mode === 'Off' : false),
  };
}

/** Display name of a catalog entry; vLLM-SR routers are "Auto (vLLM-SR)" unless named. */
export function entryTitle(data: Record<string, string>, fallback: string): string {
  if (data.displayName) return data.displayName;
  if (data.engine === 'vllm-sr') return 'Auto (vLLM-SR)';

  return data.name || fallback;
}
