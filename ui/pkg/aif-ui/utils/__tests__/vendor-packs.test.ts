import { describe, it, expect } from 'vitest';
import yaml from 'js-yaml';
import {
  parsePacks, parseSettingsConfigMap, normaliseSettings, defaultSettings, setPackMode,
  setComponentSelected, componentActive, desiredBlueprintFiles, desiredManifests, planApply,
  packInUseMessage, buildSettingsJson, detectHardware, defaultTargetCluster, workloadReferencesBlueprint,
  PACK_MANAGED_LABEL, type K8sObject, type VendorPackSettings,
} from '../vendor-packs';

function bp(name: string, bpName: string, version: string, kind = 'Blueprint'): string {
  return yaml.dump({
    apiVersion: 'ai-factory.suse.com/v1alpha1',
    kind,
    metadata:   { name, labels: { 'ai-factory.suse.com/blueprint-name': bpName, 'ai-factory.suse.com/blueprint-version': version } },
    spec:       { version },
  });
}

// Vendor names are arbitrary on purpose: the helpers must not know any.
const alpha = {
  metadata: { name: 'tf-pack-alpha', labels: { 'token-factory.suse.com/pack': 'alpha' } },
  data:     {
    'pack.yaml': yaml.dump({
      vendor:      'alpha',
      displayName: 'Alpha',
      color:       '#76B900',
      order:       1,
      detect:      { nodeLabels: ['alpha.io/gpu.present=true'], allocatable: ['alpha.com/gpu'], draDrivers: ['gpu.alpha.com'] },
      catalog:     { id: 'acat', label: 'Alpha catalog' },
      components:  [
        { id: 'engine-a', kind: 'blueprint', label: 'Engine A', status: 'available', default: true, requiresHardware: true, blueprints: ['engine-a-0.1.0.yaml'] },
        { id: 'factory', kind: 'blueprint', label: 'Factory', status: 'available', default: true, shared: true, blueprints: ['factory-0.1.0.yaml'] },
        { id: 'acat', kind: 'catalog', label: 'Alpha catalog', status: 'available', default: true },
        { id: 'extra-a', kind: 'blueprint', label: 'Extra', status: 'preview', default: false, blueprints: ['extra-a-0.1.0.yaml'] },
      ],
    }),
    'engine-a-0.1.0.yaml':  `# comment\n${ bp('engine-a-0-1-0', 'engine-a', '0.1.0') }`,
    'factory-0.1.0.yaml':   bp('factory-0-1-0', 'factory', '0.1.0'),
    'extra-a-0.1.0.yaml':   `${ bp('extra-a-0-1-0', 'extra-a', '0.1.0') }---\n${ bp('alpha-catalog', 'x', '1', 'BlueprintCatalog') }`,
  },
};

const beta = {
  metadata: { name: 'tf-pack-beta' },
  data:     {
    'pack.yaml': yaml.dump({
      vendor:      'beta',
      displayName: 'Beta',
      color:       '#ED1C24',
      order:       2,
      detect:      { nodeLabels: [], allocatable: ['beta.com/gpu'], draDrivers: [] },
      components:  [
        { id: 'engine-b', kind: 'blueprint', label: 'Engine B', status: 'preview', default: true, requiresHardware: true, blueprints: ['engine-b-0.1.0.yaml'] },
        { id: 'factory', kind: 'blueprint', label: 'Factory', status: 'available', default: true, shared: true, blueprints: ['factory-0.1.0.yaml'] },
        { id: 'bcat', kind: 'catalog', label: 'Beta catalog', status: 'available', default: true },
        { id: 'future-b', kind: 'blueprint', label: 'Future', status: 'planned', default: true, blueprints: ['future-b.yaml'] },
      ],
    }),
    'engine-b-0.1.0.yaml': bp('engine-b-0-1-0', 'engine-b', '0.1.0'),
    'factory-0.1.0.yaml':  bp('factory-0-1-0', 'factory', '0.1.0'),
  },
};

// Published in reverse order to check sorting; an unrelated ConfigMap is ignored.
const { packs, errors } = parsePacks([beta, { metadata: { name: 'unrelated' }, data: {} }, alpha] as K8sObject[]);

function names(objs: K8sObject[]): string[] {
  return objs.map((o) => `${ o.kind }/${ o.metadata?.name }`).sort();
}

describe('parsePacks', () => {
  it('parses pack ConfigMaps and orders them by `order`', () => {
    expect(errors).toEqual([]);
    expect(packs.map((p) => p.vendor)).toEqual(['alpha', 'beta']);
    expect(packs[0].components.find((c) => c.id === 'factory')?.shared).toBe(true);
    expect(packs[0].catalog).toEqual({ id: 'acat', label: 'Alpha catalog' });
  });

  it('reports a malformed pack instead of failing', () => {
    const res = parsePacks([{ metadata: { name: 'tf-pack-broken' }, data: {} }]);

    expect(res.packs).toEqual([]);
    expect(res.errors[0]).toContain('tf-pack-broken');
  });
});

describe('defaults', () => {
  it('enables the lowest-order pack with its default components and leaves the others off', () => {
    const s = normaliseSettings(null, packs, 'c-1');

    expect(s.packs.alpha).toEqual({ mode: 'Enabled', targetCluster: 'c-1', components: ['engine-a', 'factory', 'acat'] });
    expect(s.packs.beta.mode).toBe('Off');
    // The shared component is remembered in the off pack too.
    expect(s.packs.beta.components).toEqual(['factory']);
  });

  it('does not depend on the order the ConfigMaps were listed in', () => {
    expect(defaultSettings([...packs].reverse()).packs.alpha.mode).toBe('Enabled');
  });

  it('switching a pack on selects its defaults, never planned ones', () => {
    const s = setPackMode(defaultSettings(packs), packs, 'beta', 'Enabled');

    expect(s.packs.beta.components.sort()).toEqual(['bcat', 'engine-b', 'factory']);
  });

  it('treats a pack missing from saved settings as Off', () => {
    const saved = parseSettingsConfigMap({ data: { 'settings.json': JSON.stringify({ version: 1, packs: { beta: { mode: 'CatalogOnly', targetCluster: '', components: ['bcat'] } } }) } });
    const s = normaliseSettings(saved, packs, 'c-1');

    expect(s.packs.alpha.mode).toBe('Off');
    expect(s.packs.beta).toEqual({ mode: 'CatalogOnly', targetCluster: 'c-1', components: ['bcat'] });
  });

  it('picks the first downstream cluster', () => {
    expect(defaultTargetCluster(['local', 'c-1', 'c-2'])).toBe('c-1');
    expect(defaultTargetCluster(['local'])).toBe('local');
    expect(defaultTargetCluster([])).toBe('');
  });
});

describe('shared components', () => {
  it('toggling a shared component in one pack changes it in the other', () => {
    let s = setPackMode(defaultSettings(packs), packs, 'beta', 'Enabled');

    s = setComponentSelected(s, packs, 'beta', 'factory', false);
    expect(s.packs.alpha.components).not.toContain('factory');
    expect(s.packs.beta.components).not.toContain('factory');

    s = setComponentSelected(s, packs, 'alpha', 'factory', true);
    expect(s.packs.beta.components).toContain('factory');
  });

  it('a non-shared component only changes in its own pack', () => {
    const s = setComponentSelected(defaultSettings(packs), packs, 'alpha', 'engine-a', false);

    expect(s.packs.alpha.components).not.toContain('engine-a');
  });

  it('a shared component selected in two enabled packs is applied once', () => {
    const s = setPackMode(defaultSettings(packs), packs, 'beta', 'Enabled');
    const files = desiredBlueprintFiles(packs, s).map((d) => d.file);

    expect(files.filter((f) => f === 'factory-0.1.0.yaml')).toHaveLength(1);
    expect(names(desiredManifests(packs, s).manifests)).toEqual([
      'Blueprint/engine-a-0-1-0', 'Blueprint/engine-b-0-1-0', 'Blueprint/factory-0-1-0',
    ]);
  });

  it('stays on while the other pack is on, after one pack is switched off', () => {
    let s = setPackMode(defaultSettings(packs), packs, 'beta', 'Enabled');

    s = setPackMode(s, packs, 'alpha', 'Off');
    expect(names(desiredManifests(packs, s).manifests)).toEqual(['Blueprint/engine-b-0-1-0', 'Blueprint/factory-0-1-0']);
  });
});

describe('desired blueprints', () => {
  it('registers the selected blueprint components of Enabled packs, labelled pack-managed', () => {
    const { manifests, errors: errs } = desiredManifests(packs, defaultSettings(packs));

    expect(errs).toEqual([]);
    expect(names(manifests)).toEqual(['Blueprint/engine-a-0-1-0', 'Blueprint/factory-0-1-0']);
    expect(manifests.every((m) => m.metadata?.labels?.[PACK_MANAGED_LABEL] === 'true')).toBe(true);
    expect(manifests[0].metadata?.labels?.['ai-factory.suse.com/blueprint-name']).toBeDefined();
  });

  it('applies every Blueprint and BlueprintCatalog of a multi-document file', () => {
    const s = setComponentSelected(defaultSettings(packs), packs, 'alpha', 'extra-a', true);

    expect(names(desiredManifests(packs, s).manifests)).toContain('BlueprintCatalog/alpha-catalog');
  });

  it('CatalogOnly registers no Blueprints but keeps the selection', () => {
    const s = setPackMode(defaultSettings(packs), packs, 'alpha', 'CatalogOnly');

    expect(desiredBlueprintFiles(packs, s)).toEqual([]);
    expect(s.packs.alpha.components).toContain('engine-a');
    const engine = packs[0].components.find((c) => c.id === 'engine-a')!;
    const cat    = packs[0].components.find((c) => c.id === 'acat')!;

    expect(componentActive(engine, 'CatalogOnly')).toBe(false);
    expect(componentActive(cat, 'CatalogOnly')).toBe(true);
    expect(componentActive(engine, 'Enabled')).toBe(true);
  });

  it('never registers planned components, even when selected', () => {
    let s = setPackMode(defaultSettings(packs), packs, 'beta', 'Enabled');

    s = setComponentSelected(s, packs, 'beta', 'future-b', true);
    expect(desiredBlueprintFiles(packs, s).map((d) => d.file)).not.toContain('future-b.yaml');
    expect(JSON.parse(buildSettingsJson(s, packs)).packs.beta.components).not.toContain('future-b');
  });

  it('reports a referenced file missing from the pack', () => {
    const broken = parsePacks([{ ...alpha, data: { 'pack.yaml': alpha.data['pack.yaml'] } }]).packs;

    expect(desiredManifests(broken, defaultSettings(broken)).errors[0]).toContain('engine-a-0.1.0.yaml');
  });
});

describe('planApply / PackInUse', () => {
  const managed = (name: string, bpName: string, version: string, kind = 'Blueprint'): K8sObject => ({
    kind,
    metadata: { name, labels: { [PACK_MANAGED_LABEL]: 'true', 'ai-factory.suse.com/blueprint-name': bpName, 'ai-factory.suse.com/blueprint-version': version } },
  });
  const existing = [managed('engine-a-0-1-0', 'engine-a', '0.1.0'), managed('factory-0-1-0', 'factory', '0.1.0'), managed('old-cat', 'x', '1', 'BlueprintCatalog')];
  const off: VendorPackSettings = { version: 1, packs: { alpha: { mode: 'Off', targetCluster: '', components: [] } } };

  it('removes pack-managed objects that are no longer desired', () => {
    const { manifests } = desiredManifests(packs, defaultSettings(packs));
    const plan = planApply(manifests, existing, []);

    expect(names(plan.remove)).toEqual(['BlueprintCatalog/old-cat']);
    expect(plan.inUse).toEqual([]);
  });

  it('refuses when an AIWorkload references a Blueprint to remove (by blueprint-name and version)', () => {
    const workloads = [
      { metadata: { namespace: 'ns-models', name: 'engine-a-c1' }, spec: { source: { sourceType: 'Blueprint', blueprint: { name: 'engine-a', version: '0.1.0' } } } },
      { metadata: { namespace: 'ns-x', name: 'other' }, spec: { source: { blueprint: { name: 'engine-a', version: '9.9.9' } } } },
    ];
    const plan = planApply(desiredManifests(packs, off).manifests, existing, workloads);

    expect(plan.inUse).toEqual([{ blueprint: 'engine-a-0-1-0', workloads: ['ns-models/engine-a-c1'] }]);
    expect(packInUseMessage(plan.inUse)).toBe('PackInUse: engine-a-0-1-0 is used by AIWorkload(s) ns-models/engine-a-c1');
  });

  it('matches a reference by object name too', () => {
    expect(workloadReferencesBlueprint({ spec: { source: { blueprint: { name: 'factory-0-1-0' } } } }, existing[1])).toBe(true);
    expect(workloadReferencesBlueprint({ spec: { source: {} } }, existing[1])).toBe(false);
  });

  it('ignores objects without the pack-managed label', () => {
    const plan = planApply([], [{ kind: 'Blueprint', metadata: { name: 'helm-bp', labels: {} } }], []);

    expect(plan.remove).toEqual([]);
  });
});

describe('buildSettingsJson', () => {
  it('writes version, packs and updatedAt', () => {
    const out = JSON.parse(buildSettingsJson(defaultSettings(packs, 'c-1'), packs, new Date('2026-12-16T10:00:00.123Z')));

    expect(out).toEqual({
      version:   1,
      packs:     {
        alpha: { mode: 'Enabled', targetCluster: 'c-1', components: ['engine-a', 'factory', 'acat'] },
        beta:  { mode: 'Off', targetCluster: 'c-1', components: ['factory'] },
      },
      updatedAt: '2026-12-16T10:00:00Z',
    });
  });

  it('round-trips through parseSettingsConfigMap', () => {
    const json = buildSettingsJson(defaultSettings(packs), packs);

    expect(normaliseSettings(parseSettingsConfigMap({ data: { 'settings.json': json } }), packs).packs.alpha.mode).toBe('Enabled');
    expect(parseSettingsConfigMap({ data: { 'settings.json': '{not json' } })).toBeNull();
  });
});

describe('detectHardware', () => {
  const detect = packs[0].detect;

  it('detects by node label, allocatable or DRA driver', () => {
    expect(detectHardware(detect, [{ metadata: { labels: { 'alpha.io/gpu.present': 'true' } } }], [])).toBe('detected');
    expect(detectHardware(detect, [{ status: { allocatable: { 'alpha.com/gpu': '1' } } }], [])).toBe('detected');
    expect(detectHardware(detect, [], [{ spec: { driver: 'gpu.alpha.com' } }])).toBe('detected');
  });

  it('is not detected for zero allocatable or other labels', () => {
    expect(detectHardware(detect, [{ metadata: { labels: { 'alpha.io/gpu.present': 'false' } }, status: { allocatable: { 'alpha.com/gpu': '0' } } }], [])).toBe('notDetected');
  });

  it('is unknown when nodes, or needed ResourceSlices, cannot be read', () => {
    expect(detectHardware(detect, null, [])).toBe('unknown');
    expect(detectHardware(detect, [], null)).toBe('unknown');
    expect(detectHardware(packs[1].detect, [], null)).toBe('notDetected');
  });
});
