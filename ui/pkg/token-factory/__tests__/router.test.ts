import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { load as yamlLoad } from 'js-yaml';
import {
  generateConfigYaml, deriveFromConfigYaml, parseRouterJson, validate, hardwareMismatches, withoutModels, matchDetect,
  evaluateHardware, detectHardware, modelFromEntry, modelFromNgc, modelFromAim, defaultReasoning, endpointOf, renumber,
  routingFrom, routerConfigMap, saveRouter, loadRouter, isRouterOffering, hardwareMismatchesByCluster, modelClusters,
  OLLAMA_REASONING, type RouterConfig,
} from '../services/router';
import { BUILTIN_PACKS, parsePack } from '../services/packs';
import type { CatalogEntry } from '../services/token-factory';

const LIVE = readFileSync(new URL('./fixtures/vllm-sr-config.yaml', import.meta.url), 'utf8');

const entry = (name: string, apiBase: string, extra: Record<string, string> = {}, vendor = 'nvidia'): CatalogEntry => ({
  cluster: 'c-1', namespace: 'ns-models', name: `tf-catalog-${ name }`, labels: {}, vendor, managed: true,
  data: {
    name, apiBase, displayName: name, servedModel: name, engine: 'vllm', ...extra
  },
});

const ENTRIES = [
  entry('nemotron-3.5-lightning', 'http://nemotron-3-5-lightning-nim-llm.ns-models.svc.cluster.local:8000/v1', { accelerator: 'nvidia-gb10', servedModel: 'nvidia/nemotron-3.5-lightning', engine: 'nim-pool' }),
  entry('qwen3-4b', 'http://qwen3-4b-vllm.ns-models.svc.cluster.local:8000/v1', { accelerator: 'nvidia-gb10' }),
];

const base = (): RouterConfig => ({
  version:      1,
  defaultModel: 'qwen3-4b',
  models:       [
    {
      name: 'nemotron', displayName: 'Nemotron', providerModelId: 'nvidia/nemotron-3.5-lightning', vendor: 'nvidia', accelerator: 'nvidia-gb10', source: 'registered',
      reasoning: { type: 'chat_template_kwargs', parameter: 'enable_thinking' }, backends: [{ name: 'nim', endpoint: 'nim.ns-models.svc.cluster.local:8000', weight: 100 }],
    },
    {
      name: 'qwen3-4b', displayName: 'Qwen', providerModelId: 'qwen3-4b', vendor: 'nvidia', accelerator: 'nvidia-gb10', source: 'registered',
      reasoning: { family: 'qwen3' }, backends: [{ name: 'vllm', endpoint: 'qwen.ns-models.svc.cluster.local:8000', weight: 70 }, { name: 'vllm-b', endpoint: 'qwen-b.ns-models.svc.cluster.local:8000', weight: 30 }],
    },
    {
      name: 'gpt-oss-20b', displayName: 'gpt-oss', providerModelId: 'openai/gpt-oss-20b', vendor: 'amd', accelerator: 'amd-instinct-mi300x', source: 'aim',
      reasoning: null, backends: [{ name: 'aim', endpoint: 'aim-gpt-oss-20b.ns-models-amd.svc.cluster.local:8000', weight: 100 }],
    },
  ],
  rules: [
    {
      name: 'chat', description: 'Small talk', priority: 5, operator: 'AND', conditions: [], model: 'qwen3-4b', useReasoning: false,
    },
    {
      name: 'stem', description: 'Math and code', priority: 20, operator: 'OR', conditions: [{ type: 'domain', name: 'math' }, { type: 'domain', name: 'computer science' }, { type: 'keyword', name: 'net' }], model: 'nemotron', useReasoning: true,
    },
    {
      name: 'private', description: 'PII stays on AMD', priority: 30, operator: 'OR', conditions: [{ type: 'pii', name: 'personal_data' }], model: 'gpt-oss-20b', useReasoning: false,
    },
  ],
  keywords: [{ name: 'net', operator: 'OR', keywords: ['outage', 'packet loss'] }],
  pii:      { enabled: true },
});

describe('generateConfigYaml', () => {
  const y: any = yamlLoad(generateConfigYaml(base(), LIVE));

  it('writes the fixed parts of a v0.5 config', () => {
    expect(y.version).toBe('v0.5');
    expect(y.listeners).toEqual([{ name: 'http-8899', address: '0.0.0.0', port: 8899, timeout: '300s' }]);
    expect(y.entrypoints).toEqual([{ model_names: ['auto'], recipe: 'default', default: true }]);
    expect(y.providers.defaults).toEqual({ model: 'qwen3-4b' });
  });

  it('maps models, backends and weights; omits null reasoning', () => {
    expect(y.providers.models[1]).toEqual({
      name: 'qwen3-4b', provider_model_id: 'qwen3-4b', reasoning: { family: 'qwen3' },
      backend_refs: [
        { name: 'vllm', provider: 'vllm', endpoint: 'qwen.ns-models.svc.cluster.local:8000', protocol: 'http', weight: 70 },
        { name: 'vllm-b', provider: 'vllm', endpoint: 'qwen-b.ns-models.svc.cluster.local:8000', protocol: 'http', weight: 30 },
      ],
    });
    expect('reasoning' in y.providers.models[2]).toBe(false);
  });

  it('lists only the domains used, keywords and pii', () => {
    const s = y.recipes[0].signals;

    expect(s.domains).toEqual([{ name: 'math', description: 'math', labels: ['math'] }, { name: 'computer science', description: 'computer science', labels: ['computer science'] }]);
    expect(s.keywords).toEqual([{ name: 'net', operator: 'OR', keywords: ['outage', 'packet loss'] }]);
    expect(s.pii).toEqual([{ name: 'personal_data', description: 'Personal data', predicate: { gte: 0.5 } }]);
  });

  it('orders decisions by priority and appends default-route', () => {
    const d = y.recipes[0].decisions;

    expect(d.map((x: any) => `${ x.name }:${ x.priority }`)).toEqual(['private:30', 'stem:20', 'chat:5', 'default-route:1']);
    expect(d[1]).toEqual({
      name: 'stem', description: 'Math and code', priority: 20, rules: { operator: 'OR', conditions: [{ type: 'domain', name: 'math' }, { type: 'domain', name: 'computer science' }, { type: 'keyword', name: 'net' }] }, modelRefs: [{ model: 'nemotron', use_reasoning: true }],
    });
    expect(d[3]).toEqual({
      name: 'default-route', description: 'Default model', priority: 1, rules: { operator: 'AND', conditions: [] }, modelRefs: [{ model: 'qwen3-4b', use_reasoning: false }],
    });
  });

  it('preserves the previous global section, and omits it when there is none', () => {
    expect(y.global.services.response_api.ttl_seconds).toBe(86400);
    expect(y.global).toEqual((yamlLoad(LIVE) as any).global);
    expect('global' in (yamlLoad(generateConfigYaml(base())) as any)).toBe(false);
  });

  it('leaves out empty signal kinds', () => {
    const m = base();

    m.keywords = [];
    m.pii.enabled = false;
    m.rules = [];
    expect((yamlLoad(generateConfigYaml(m)) as any).recipes[0].signals).toEqual({});
  });
});

describe('deriveFromConfigYaml (live tf-telco-ops config)', () => {
  const m = deriveFromConfigYaml(LIVE, ENTRIES);

  it('reads models, backends and reasoning; vendor and accelerator from the catalog', () => {
    expect(m.defaultModel).toBe('qwen3-4b');
    expect(m.models.map(x => x.name)).toEqual(['nemotron-3.5-lightning', 'qwen3-4b']);
    expect(m.models[0]).toMatchObject({
      providerModelId: 'nvidia/nemotron-3.5-lightning', vendor: 'nvidia', accelerator: 'nvidia-gb10', source: 'registered', catalogRef: 'nemotron-3.5-lightning',
      backends: [{ name: 'nim', endpoint: 'nemotron-3-5-lightning-nim-llm.ns-models.svc.cluster.local:8000', weight: 100 }],
    });
    expect(m.models[0].reasoning).toMatchObject({ type: 'chat_template_kwargs', parameter: 'enable_thinking' });
    expect(m.models[1].reasoning).toEqual({ family: 'qwen3' });
  });

  it('reads the decisions in priority order, without default-route', () => {
    expect(m.rules.map(r => `${ r.name }:${ r.priority }:${ r.model }`)).toEqual(['stem-reasoning:20:nemotron-3.5-lightning', 'general-chat:5:qwen3-4b']);
    expect(m.rules[0].conditions.map(c => c.name)).toEqual(['math', 'physics', 'chemistry', 'computer science', 'engineering']);
    expect(m.rules[0].useReasoning).toBe(true);
    expect(m.keywords).toEqual([]);
    expect(m.pii.enabled).toBe(false);
    expect(validate(m)).toEqual([]);
  });

  it('guesses the vendor from the endpoint without a catalog entry', () => {
    const d = deriveFromConfigYaml(LIVE);

    expect(d.models.map(x => `${ x.vendor }:${ x.source }`)).toEqual(['nvidia:manual', 'nvidia:manual']);
  });

  it('round-trips through the generator', () => {
    const again = deriveFromConfigYaml(generateConfigYaml(m, LIVE), ENTRIES);

    expect(again.rules).toEqual(m.rules);
    expect(again.models.map(x => x.backends)).toEqual(m.models.map(x => x.backends));
  });

  it('parses tf-router.json', () => {
    const j = parseRouterJson(JSON.stringify({ ...base(), rules: renumber(base().rules) }));

    expect(j.rules.map(r => r.priority)).toEqual([30, 20, 10]);
    expect(j.models).toHaveLength(3);
  });
});

describe('validate', () => {
  it('accepts a valid model', () => {
    expect(validate(base())).toEqual([]);
  });

  it('reports each problem', () => {
    const m = base();

    m.models.push({ ...m.models[0] });
    m.models[1].backends[0].weight = 0;
    m.rules[0].model = 'missing';
    m.rules[1].conditions.push({ type: 'keyword', name: 'nope' });
    m.pii.enabled = false;
    m.defaultModel = 'ghost';
    const errs = validate(m).join('\n');

    expect(errs).toMatch('Model name nemotron is used twice');
    expect(errs).toMatch('weight above 0');
    expect(errs).toMatch('Rule chat: choose a target model');
    expect(errs).toMatch('keyword set nope is not defined');
    expect(errs).toMatch('turn on PII detection');
    expect(errs).toMatch('default model');
  });

  it('needs at least one model', () => {
    expect(validate({ ...base(), models: [], rules: [] })).toContain('Add at least one model.');
  });
});

describe('hardware', () => {
  const packs = BUILTIN_PACKS;
  const gb10Node = {
    metadata: { labels: { 'nvidia.com/gpu.present': 'true', 'feature.node.kubernetes.io/pci-10de.present': 'true' } },
    status:   { allocatable: { cpu: '20' } },
  };
  const gb10Slice = { spec: { driver: 'gpu.nvidia.com', devices: [{ name: 'gpu-0', attributes: { productName: { string: 'NVIDIA GB10' }, type: { string: 'gpu' } } }] } };

  it('evaluates node labels, allocatable and DRA drivers', () => {
    expect(matchDetect(packs[0].detect, [gb10Node], [gb10Slice])).toEqual({ via: 'gpu.nvidia.com', products: ['NVIDIA GB10'] });
    expect(matchDetect(packs[0].detect, [gb10Node], [])?.via).toBe('nvidia.com/gpu.present=true');
    expect(matchDetect(packs[1].detect, [gb10Node], [gb10Slice])).toBeNull();
    expect(matchDetect(packs[1].detect, [{ metadata: { labels: {} }, status: { allocatable: { 'amd.com/gpu': '8' } } }], [])?.via).toBe('amd.com/gpu');
    expect(matchDetect(packs[1].detect, [{ metadata: { labels: {} }, status: { allocatable: { 'amd.com/gpu': '0' } } }], [])).toBeNull();
    expect(matchDetect({ nodeLabels: ['x/present'], allocatable: [], draDrivers: [] }, [{ metadata: { labels: { 'x/present': 'yes' } } }], [])?.via).toBe('x/present');
  });

  it('summarises the GB10 lab', () => {
    const h = evaluateHardware(packs, [gb10Node], [gb10Slice]);

    expect(h.detected).toEqual({ nvidia: true, amd: false });
    expect(h.summary).toBe('NVIDIA GB10 (gpu.nvidia.com)');
  });

  it('is unknown without nodes, or DRA-only without slices', () => {
    expect(evaluateHardware(packs, null, null).detected).toEqual({ nvidia: 'unknown', amd: 'unknown' });
    expect(evaluateHardware(packs, [], null).detected).toEqual({ nvidia: 'unknown', amd: false });
  });

  it('reads pack detect rules from pack.yaml', () => {
    const p = parsePack('vendor: amd\ndetect:\n  nodeLabels: ["a=b"]\n  allocatable: ["amd.com/gpu"]\n');

    expect(p?.detect).toEqual({ nodeLabels: ['a=b'], allocatable: ['amd.com/gpu'], draDrivers: [] });
    expect(parsePack('vendor: nvidia')?.detect.draDrivers).toEqual(['gpu.nvidia.com']);
  });

  it('detectHardware falls back through the ResourceSlice API versions', async() => {
    const urls: string[] = [];
    const store = {
      dispatch: vi.fn(async(_a: string, { url }: any) => {
        urls.push(url);
        if (url.endsWith('/api/v1/nodes')) return { items: [gb10Node] };
        if (url.includes('/resource.k8s.io/v1beta2/')) return { items: [gb10Slice] };
        throw { _status: 404 };
      }),
    };
    const h = await detectHardware(store, 'c-1', packs);

    expect(urls.slice(1)).toEqual(['/k8s/clusters/c-1/apis/resource.k8s.io/v1/resourceslices', '/k8s/clusters/c-1/apis/resource.k8s.io/v1beta2/resourceslices']);
    expect(h.summary).toBe('NVIDIA GB10 (gpu.nvidia.com)');
  });

  it('flags models whose vendor is not detected, never neutral or unknown', () => {
    const m = base();

    m.models.push({ ...m.models[0], name: 'router-x', vendor: 'neutral' });
    expect(hardwareMismatches(m, { nvidia: true, amd: false })).toEqual([{ model: 'gpt-oss-20b', displayName: 'gpt-oss', vendor: 'amd', accelerator: 'amd-instinct-mi300x' }]);
    expect(hardwareMismatches(m, { nvidia: true, amd: 'unknown' })).toEqual([]);
  });

  it('withoutModels points orphaned rules at the default model', () => {
    const m = withoutModels(base(), ['gpt-oss-20b']);

    expect(m.models.map(x => x.name)).toEqual(['nemotron', 'qwen3-4b']);
    expect(m.rules.find(r => r.name === 'private')?.model).toBe('qwen3-4b');
    expect(validate({ ...m, pii: { enabled: true } })).toEqual([]);
    const n = withoutModels(base(), ['qwen3-4b']);

    expect(n.defaultModel).toBe('nemotron');
    expect(n.rules.find(r => r.name === 'chat')?.model).toBe('nemotron');
  });
});

describe('model sources', () => {
  it('registered entries use the endpoint host:port', () => {
    expect(endpointOf('http://qwen3-4b-vllm.ns-models.svc.cluster.local:8000/v1/')).toBe('qwen3-4b-vllm.ns-models.svc.cluster.local:8000');
    expect(modelFromEntry(ENTRIES[0])).toMatchObject({
      name: 'nemotron-3.5-lightning', providerModelId: 'nvidia/nemotron-3.5-lightning', vendor: 'nvidia', accelerator: 'nvidia-gb10', source: 'registered',
      reasoning: { type: 'chat_template_kwargs', parameter: 'enable_thinking' }, backends: [{ name: 'nim-pool', endpoint: 'nemotron-3-5-lightning-nim-llm.ns-models.svc.cluster.local:8000', weight: 100 }],
    });
  });

  it('NGC and AIM cards get the not-deployed endpoints', () => {
    const n = modelFromNgc({ id: 'nim/nvidia/nemotron-3.5-lightning-30b-a3b', publisherTeam: 'nvidia', name: 'nemotron-3.5-lightning-30b-a3b', displayName: 'Nemotron' } as any);

    expect(n).toMatchObject({ source: 'ngc', vendor: 'nvidia', providerModelId: 'nvidia/nemotron-3.5-lightning-30b-a3b', backends: [{ endpoint: 'nemotron-3-5-lightning-30b-a3b.ns-models.svc.cluster.local:8000' }] });
    const a = modelFromAim({
      id: 'aim-qwen-qwen3-32b', model: 'Qwen/Qwen3-32B', name: 'Qwen3-32B', displayName: 'Qwen3-32B', family: 'instinct', gpus: ['MI250X', 'MI300X', 'MI355X'],
    } as any);

    expect(a).toMatchObject({
      name: 'qwen3-32b', source: 'aim', vendor: 'amd', accelerator: 'amd-instinct-mi300x', providerModelId: 'Qwen/Qwen3-32B', reasoning: { family: 'qwen3' },
      backends: [{ name: 'aim', endpoint: 'tf-aim.ns-models-amd.svc.cluster.local:8000', weight: 100 }],
    });
  });

  it('defaults reasoning by family', () => {
    expect(defaultReasoning('Qwen/Qwen3-8B')).toEqual({ family: 'qwen3' });
    expect(defaultReasoning('nvidia/nemotron-3-nano')).toEqual({ type: 'chat_template_kwargs', parameter: 'enable_thinking' });
    expect(defaultReasoning('meta/llama-3.1-8b')).toBeNull();
  });
});

describe('API', () => {
  it('reads the routing headers forwarded by LiteLLM', () => {
    const res = Object.defineProperties({ model: 'qwen3-4b', choices: [{ message: { content: 'Hi there' } }] }, {
      _headers: { value: { 'llm_provider-x-vsr-selected-model': 'nemotron-3.5-lightning', 'llm_provider-x-vsr-selected-decision': 'stem-reasoning' } },
      _status:  { value: 200 },
    });

    expect(routingFrom(res)).toEqual({ model: 'nemotron-3.5-lightning', decision: 'stem-reasoning', content: 'Hi there', status: 200 });
  });

  it('builds the ConfigMap with all three keys and the label', () => {
    const cm = routerConfigMap(base(), LIVE, null, 'telco-ops', new Date('2026-12-16T12:00:00.123Z'));

    expect(cm.metadata.labels).toEqual({ 'token-factory.suse.com/router-config': 'true', 'token-factory.suse.com/factory': 'telco-ops' });
    expect(JSON.parse(cm.data['tf-router.json']).updatedAt).toBe('2026-12-16T12:00:00Z');
    expect(cm.data['tools_db.json']).toBe('[]');
    expect((yamlLoad(cm.data['config.yaml']) as any).global).toBeTruthy();
  });

  it('saveRouter creates the ConfigMap on first save, else updates it keeping tools_db', async() => {
    const calls: any[] = [];
    const missing = { dispatch: vi.fn(async(_a: string, req: any) => { calls.push(req); if (!req.method) throw { _status: 404 }; return {}; }) };

    await saveRouter(missing, { cluster: 'c-1', namespace: 'tf-x', name: 'x' }, base());
    expect(calls[1]).toMatchObject({ method: 'POST', url: '/k8s/clusters/c-1/api/v1/namespaces/tf-x/configmaps' });
    calls.length = 0;
    const present = {
      dispatch: vi.fn(async(_a: string, req: any) => {
        calls.push(req);

        return req.method ? {} : { metadata: { name: 'tf-router-config', resourceVersion: '7', labels: { a: 'b' } }, data: { 'config.yaml': LIVE, 'tools_db.json': '[{"tool":1}]' } };
      }),
    };

    await saveRouter(present, { cluster: 'c-1', namespace: 'tf-x', name: 'x' }, base());
    expect(calls[1].method).toBe('PUT');
    expect(calls[1].data.metadata.resourceVersion).toBe('7');
    expect(calls[1].data.metadata.labels.a).toBe('b');
    expect(calls[1].data.data['tools_db.json']).toBe('[{"tool":1}]');
  });

  it('loadRouter derives from the legacy vllm-sr-config when tf-router-config is missing', async() => {
    const store = {
      dispatch: vi.fn(async(_a: string, { url }: any) => {
        if (url.endsWith('/vllm-sr-config')) return { data: { 'config.yaml': LIVE } };
        throw { _status: 404 };
      }),
    };
    const r = await loadRouter(store, { cluster: 'c-1', namespace: 'tf-x' }, ENTRIES);

    expect(r.from).toBe('legacy');
    expect(r.config.models).toHaveLength(2);
  });

  it('recognises the router offering', () => {
    expect(isRouterOffering({ engine: '', apiBase: 'http://vllm-sr:8899/v1' })).toBe(true);
    expect(isRouterOffering({ engine: 'vllm-sr', apiBase: '' })).toBe(true);
    expect(isRouterOffering({ engine: 'nim-pool', apiBase: 'http://nim:8000/v1' })).toBe(false);
  });
});

describe('multi-cluster routing (TF-SR-035)', () => {
  const edge = (): CatalogEntry => ({
    cluster: 'c-edge', namespace: 'ns-models', name: 'tf-catalog-qwen3-5-0-8b-cpu', labels: {}, vendor: '', managed: true,
    data: {
      name: 'qwen3.5-0.8b-cpu', displayName: 'Qwen3.5 0.8B (CPU, Ollama)', engine: 'ollama', accelerator: 'cpu', servedModel: 'qwen3.5:0.8b',
      apiBase: 'http://169.254.100.1:31434/v1', apiBaseInCluster: 'http://ollama.ns-models.svc.cluster.local:11434/v1',
    },
  });

  it('a model from another cluster keeps its cluster and uses the external endpoint', () => {
    const m = modelFromEntry(edge(), 'c-gpu');

    expect(m.cluster).toBe('c-edge');
    expect(m.backends[0].endpoint).toBe('169.254.100.1:31434');
    expect(m.providerModelId).toBe('qwen3.5:0.8b');
    expect(m.accelerator).toBe('cpu');
  });

  it('a model on the factory cluster uses the in-cluster endpoint and has no cluster', () => {
    const m = modelFromEntry(edge(), 'c-edge');

    expect(m.cluster).toBeUndefined();
    expect(m.backends[0].endpoint).toBe('ollama.ns-models.svc.cluster.local:11434');
  });

  it('without the factory cluster the behaviour is unchanged', () => {
    const m = modelFromEntry(ENTRIES[1]);

    expect(m.cluster).toBeUndefined();
    expect(m.backends[0].endpoint).toBe('qwen3-4b-vllm.ns-models.svc.cluster.local:8000');
  });

  it('Ollama models get the top-level reasoning_effort control, "none" when reasoning is off', () => {
    const m = modelFromEntry(edge(), 'c-gpu');

    expect(m.reasoning).toEqual(OLLAMA_REASONING);
    const cfg: RouterConfig = { ...base(), models: [...base().models, m] };
    const y: any = yamlLoad(generateConfigYaml(cfg));
    const out = y.providers.models.find((x: any) => x.name === m.name);

    expect(out.reasoning).toMatchObject({ type: 'top_level_reasoning_effort', parameter: 'reasoning_effort', disabled: 'none' });
    expect(out.backend_refs[0].endpoint).toBe('169.254.100.1:31434');
  });

  it('the cluster survives tf-router.json round trips', () => {
    const cfg: RouterConfig = { ...base(), models: [...base().models, modelFromEntry(edge(), 'c-gpu')] };
    const back = parseRouterJson(JSON.stringify(cfg));

    expect(back.models.find(m => m.name === 'qwen3.5-0.8b-cpu')?.cluster).toBe('c-edge');
    expect(back.models.find(m => m.name === 'nemotron')?.cluster).toBeUndefined();
  });

  it('modelClusters lists the factory cluster and each model cluster once', () => {
    const cfg: RouterConfig = { ...base(), models: [...base().models, modelFromEntry(edge(), 'c-gpu')] };

    expect(modelClusters(cfg, 'c-gpu')).toEqual(['c-gpu', 'c-edge']);
  });

  it('hardware is checked on the cluster each model runs on; CPU models are never flagged', () => {
    const amdRemote = { ...base().models[2], cluster: 'c-amd' };
    const cfg: RouterConfig = { ...base(), models: [base().models[0], amdRemote, modelFromEntry(edge(), 'c-gpu')] };

    // the AMD model runs on c-amd, which has AMD GPUs: no mismatch even though the factory cluster has none
    expect(hardwareMismatchesByCluster(cfg, 'c-gpu', {
      'c-gpu': { nvidia: true, amd: false }, 'c-amd': { nvidia: false, amd: true }, 'c-edge': { nvidia: false, amd: false },
    })).toEqual([]);
    // the same model on a cluster without AMD is flagged with that cluster
    expect(hardwareMismatchesByCluster(cfg, 'c-gpu', {
      'c-gpu': { nvidia: true, amd: false }, 'c-amd': { nvidia: false, amd: false }, 'c-edge': { nvidia: false, amd: false },
    })).toEqual([{ model: 'gpt-oss-20b', displayName: 'gpt-oss', vendor: 'amd', accelerator: 'amd-instinct-mi300x', cluster: 'c-amd' }]);
    // an unread cluster counts as unknown
    expect(hardwareMismatchesByCluster(cfg, 'c-gpu', { 'c-gpu': { nvidia: true, amd: false } })).toEqual([]);
  });
});

describe('router install (TF-SR-030)', () => {
  const nf = Object.assign(new Error('nf'), { _status: 404 });
  const f = { cluster: 'c-1', namespace: 'tf-new', name: 'new' };
  const qwen = entry('qwen3.5-2b', 'http://qwen3-5-2b-frontend.ns-models.svc.cluster.local:8000/v1', { engine: 'dynamo' });

  it('starter config: one model as default, valid', async() => {
    const { starterRouter } = await import('../services/router');
    const cfg = starterRouter(qwen, 'c-1');

    expect(cfg.defaultModel).toBe('qwen3.5-2b');
    expect(cfg.models).toHaveLength(1);
    expect(validate(cfg)).toEqual([]);
  });

  it('writes tf-router-config when missing, then the tf-router AIWorkload', async() => {
    const { installRouter } = await import('../services/router');
    const calls: any[] = [];
    const store = {
      dispatch: vi.fn(async(_a: string, p: any) => {
        calls.push(p);
        if (!p.method) throw nf;

        return {};
      })
    };

    await installRouter(store, f, qwen);
    const writes = calls.filter(c => c.method === 'POST');

    expect(writes[0].data.metadata.name).toBe('tf-router-config');
    expect(writes[1].url).toBe('/v1/aif-operator/api/v1/namespaces/tf-new/aiworkloads');
    expect(writes[1].data).toMatchObject({ metadata: { name: 'tf-router-new' }, spec: { targetClusters: ['c-1'], source: { blueprint: { name: 'tf-router', version: '0.2.0' } } } });
  });

  it('keeps an existing config and tolerates an existing AIWorkload (409)', async() => {
    const { installRouter } = await import('../services/router');
    const store = {
      dispatch: vi.fn(async(_a: string, p: any) => {
        if (p.method === 'POST') throw Object.assign(new Error('exists'), { _status: 409 });

        return { data: {} };
      })
    };

    await expect(installRouter(store, f, qwen)).resolves.toBeUndefined();
    expect(store.dispatch.mock.calls.filter(([, p]: any) => p.method === 'PUT')).toHaveLength(0);
  });

  it('hasRouter: AIWorkload or catalog entry', async() => {
    const { hasRouter } = await import('../services/router');

    expect(await hasRouter({ dispatch: vi.fn(async() => { throw nf }) }, f)).toBe(false);
    expect(await hasRouter({ dispatch: vi.fn(async(_a: string, p: any) => { if (p.url.includes('aiworkloads')) throw nf; return {}; }) }, f)).toBe(true);
  });
});

describe('chat_template_kwargs reasoning can be switched off (vLLM-SR validator)', () => {
  it('adds modes so use_reasoning=false is valid (default route, rules)', async() => {
    const { wireReasoning, generateConfigYaml: gen } = await import('../services/router');

    expect(wireReasoning({ type: 'chat_template_kwargs', parameter: 'enable_thinking' })).toEqual({
      type: 'chat_template_kwargs', parameter: 'enable_thinking', modes: ['enabled', 'disabled'], default_mode: 'enabled',
    });
    expect(wireReasoning({ family: 'qwen3' })).toEqual({ family: 'qwen3' });
    const keep = { type: 'chat_template_kwargs', parameter: 'enable_thinking', disabled: 'false' };

    expect(wireReasoning(keep)).toBe(keep);
    const cfg: RouterConfig = {
      version: 1, defaultModel: 'nemotron-3.5-lightning', rules: [], keywords: [], pii: { enabled: true },
      models: [{
        name: 'nemotron-3.5-lightning', displayName: 'N', providerModelId: 'nvidia/nemotron-3.5-lightning', vendor: 'nvidia', accelerator: 'nvidia-gb10', source: 'registered',
        reasoning: { type: 'chat_template_kwargs', parameter: 'enable_thinking' }, backends: [{ name: 'nim', endpoint: 'n:8000', weight: 100 }],
      }],
    };
    const y: any = yamlLoad(gen(cfg, ''));

    expect(y.providers.models[0].reasoning.modes).toEqual(['enabled', 'disabled']);
    expect(y.recipes[0].decisions.find((d: any) => d.name === 'default-route').modelRefs[0].use_reasoning).toBe(false);
  });
});

describe('router health', () => {
  it('reads the fatal reason of a crash-looping router', async() => {
    const { routerHealth, fatalFromLog } = await import('../services/router');
    const log = 'banner\n{"level":"fatal","ts":"x","msg":"runtime_config_load_failed","error":"use_reasoning=false is not supported"}\n';

    expect(fatalFromLog(log)).toBe('runtime_config_load_failed: use_reasoning=false is not supported');
    const store = {
      dispatch: vi.fn(async(_a: string, p: any) => (p.url.includes('/log?') ? log : {
        items: [{ metadata: { name: 'vllm-sr-1' }, status: { containerStatuses: [{ ready: false, restartCount: 9, state: { waiting: { reason: 'CrashLoopBackOff' } } }] } }]
      }))
    };
    const h = await routerHealth(store, { cluster: 'c-1', namespace: 'tf-x' });

    expect(h).toEqual({ state: 'failing', message: 'runtime_config_load_failed: use_reasoning=false is not supported' });
    expect(await routerHealth({ dispatch: vi.fn(async() => ({ items: [{ metadata: { name: 'a' }, status: { containerStatuses: [{ ready: true }] } }] })) }, { cluster: 'c-1', namespace: 'tf-x' })).toEqual({ state: 'running', message: '' });
    expect((await routerHealth({ dispatch: vi.fn(async() => ({ items: [] })) }, { cluster: 'c-1', namespace: 'tf-x' })).state).toBe('missing');
  });

  it('flags models with no ready endpoints on the factory cluster', async() => {
    const { unavailableModels } = await import('../services/router');
    const cfg: RouterConfig = {
      version: 1, defaultModel: 'a', rules: [], keywords: [], pii: { enabled: false },
      models: [
        { name: 'a', displayName: 'a', providerModelId: 'a', vendor: 'nvidia', accelerator: '', source: 'registered', reasoning: null, backends: [{ name: 'b', endpoint: 'nim-a.ns-models.svc.cluster.local:8000', weight: 100 }] },
        { name: 'b', displayName: 'b', providerModelId: 'b', vendor: 'nvidia', accelerator: '', source: 'registered', reasoning: null, backends: [{ name: 'b', endpoint: 'nim-b.ns-models.svc.cluster.local:8000', weight: 100 }] },
        { name: 'edge', displayName: 'e', providerModelId: 'e', vendor: 'neutral', accelerator: 'cpu', source: 'registered', cluster: 'c-2', reasoning: null, backends: [{ name: 'o', endpoint: '169.254.100.1:31434', weight: 100 }] },
      ],
    };
    const store = { dispatch: vi.fn(async(_a: string, p: any) => (p.url.endsWith('/nim-a') ? { subsets: [] } : { subsets: [{ addresses: [{ ip: '1' }] }] })) };

    expect(Object.keys(await unavailableModels(store, cfg, 'c-1'))).toEqual(['a']);
  });
});
