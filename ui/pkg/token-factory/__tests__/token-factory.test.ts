import { describe, expect, it, vi } from 'vitest';
import {
  hashAccessCode, newAccessCode, loadFactoryData, createTenant, ratedCost, setTenantOfferings, publishOffering, unpublishOffering,
  registerCatalogEntry, unregisterCatalogEntry, parseTiers, sortTiers, changeTenantTier, TIERS, type Factory, type Offering, type CatalogEntry,
} from '../services/token-factory';
import { matchNgc, type NgcModel } from '../services/ngc';

const factory = { name: 'factory-a', namespace: 'tf-factory-a', cluster: 'c-1' } as Factory;

// A fake Rancher store: the Secret read and the LiteLLM service-proxy calls.
function fakeStore(routes: Record<string, (req: any) => any>) {
  const calls: any[] = [];
  const store = {
    calls,
    dispatch: vi.fn(async (_action: string, req: any) => {
      calls.push(req);
      if (req.url.endsWith('/secrets/tf-credentials')) return { data: { PROXY_MASTER_KEY: btoa('sk-master') } };
      const path = req.url.split('/proxy')[1]?.split('?')[0];
      const h = routes[path];

      if (!h) throw Object.assign(new Error(`unexpected ${ path }`), { _status: 404 });

      return h(req);
    }),
  };

  return store;
}

describe('access codes', () => {
  it('hashes like tf-api (sha256 of upper(trim(code)))', async () => {
    // Reference value: Go tenant.HashAccessCode / python hashlib on the upper-cased code.
    expect(await hashAccessCode('  tfa-abcde-fghij-klmno-pqrs2 ')).toBe('3f1266e9185f565b5c1b0937c3d33160c4756664cc2713f10d5d92764199a34d');
  });

  it('generates tfa-XXXXX-XXXXX-XXXXX-XXXXX in base32', () => {
    const codes = new Set(Array.from({ length: 50 }, newAccessCode));

    expect(codes.size).toBe(50);
    for (const c of codes) expect(c).toMatch(/^tfa-[A-Z2-7]{5}-[A-Z2-7]{5}-[A-Z2-7]{5}-[A-Z2-7]{5}$/);
  });
});

describe('createTenant', () => {
  it('stores only the hash and sends the master key in x-litellm-api-key', async () => {
    let body: any;
    const store = fakeStore({
      '/team/list': () => [],
      '/team/new':  (req) => { body = req.data; return { team_id: 't1', team_alias: req.data.team_alias, metadata: req.data.metadata }; },
    });
    const res = await createTenant(store, factory, { name: 'retail-bot', displayName: 'Retail', contact: '', defaultTier: 'Not A Tier!', monthlyTokenCap: 1000, monthlyBudget: null });

    expect(body.metadata.tf.accessCodeSha256).toBe(await hashAccessCode(res.accessCode));
    expect(JSON.stringify(body)).not.toContain(res.accessCode);
    expect(body.metadata.tf.defaultTier).toBe('standard');
    expect(body.max_budget).toBeUndefined();
    const proxied = store.calls.filter(c => c.url.includes('/proxy/'));

    expect(proxied.every(c => c.headers['x-litellm-api-key'] === 'sk-master')).toBe(true);
    expect(proxied[0].url).toContain('/k8s/clusters/c-1/api/v1/namespaces/tf-factory-a/services/http:litellm:4000/proxy/team/list');
  });

  it('rejects invalid and duplicate names', async () => {
    const store = fakeStore({ '/team/list': () => [{ team_id: 'x', team_alias: 'dup', metadata: { tf: { tenant: true } } }] });

    await expect(createTenant(store, factory, { name: 'Bad Name', displayName: '', contact: '', defaultTier: 'standard', monthlyTokenCap: 0, monthlyBudget: null })).rejects.toThrow(/lowercase/);
    await expect(createTenant(store, factory, { name: 'dup', displayName: '', contact: '', defaultTier: 'standard', monthlyTokenCap: 0, monthlyBudget: null })).rejects.toThrow(/exists/);
  });
});

describe('loadFactoryData', () => {
  it('splits usage by tenant from one activity call and computes month-to-date', async () => {
    const m = (tokens: number, spend = 0.01) => ({ metrics: { prompt_tokens: tokens / 2, completion_tokens: tokens / 2, total_tokens: tokens, api_requests: 1, failed_requests: 0, spend } });
    const store = fakeStore({
      '/team/list': () => [
        { team_id: 'a', team_alias: 'alpha', metadata: { tf: { tenant: true, displayName: 'Alpha', monthlyTokenCap: 1000, accessCodeSha256: 'h' } } },
        { team_id: 'z', team_alias: 'legacy', metadata: {} },
      ],
      '/team/daily/activity': () => ({
        results: [
          { date: '2026-11-30', metrics: m(400).metrics, breakdown: { entities: { a: m(400) }, model_groups: {}, api_keys: {} } },
          { date: '2026-12-02', metrics: m(300).metrics, breakdown: { entities: { a: m(100), z: m(200) }, model_groups: { nemo: m(300) }, api_keys: { k1: { ...m(100), metadata: { key_alias: 'prod' } } } } },
        ],
      }),
      '/key/list':   () => ({ keys: [{ token: 'k1', key_alias: 'prod', key_name: 'sk-...abcd', team_id: 'a', metadata: { tf_tier: 'batch' } }, { token: 'k9', team_id: 'z' }] }),
      '/model/info': () => ({ data: [{ model_name: 'nemo', litellm_params: { input_cost_per_token: 2e-7, output_cost_per_token: 6e-7 }, model_info: { engine: 'nim-pool' } }] }),
    });
    const d = await loadFactoryData(store, factory, 3, new Date('2026-12-03T10:00:00Z'));

    expect(d.usage.daily).toHaveLength(3);
    expect(d.usage.totals.totalTokens).toBe(300); // Nov 30 is outside the window (Dec 1-3)
    expect(d.tenants).toHaveLength(1);
    expect(d.tenants[0]).toMatchObject({ id: 'a', monthToDate: 100, keyCount: 1, monthlyTokenCap: 1000, hasAccessCode: true });
    expect(d.tenants[0].window.totalTokens).toBe(100);
    expect(d.tenants[0].projected).toBe(Math.round((100 / 3) * 31));
    expect(d.usage.byTenant.map(s => s.label)).toEqual(['Not a tenant', 'Alpha']);
    expect(d.keys.map(k => k.token)).toEqual(['k1']);
    expect(d.otherTeams).toBe(1);
    expect(d.offerings[0]).toMatchObject({ inputPerM: 0.2, outputPerM: 0.6, engine: 'nim-pool' });
  });
});

describe('rate card', () => {
  const metrics = { prompt_tokens: 1_000_000, completion_tokens: 500_000, total_tokens: 1_500_000, api_requests: 3, failed_requests: 0, spend: 0.5 };

  it('ratedCost prices tokens at a rate, else uses the list-price spend', () => {
    expect(ratedCost(metrics)).toBe(0.5);
    expect(ratedCost(metrics, { inputPerM: 0.1, outputPerM: 0.4 })).toBeCloseTo(0.3, 10);
  });

  it('re-prices the overridden offering for the tenant, its keys and the totals', async () => {
    const bucket = (m: any, keys: Record<string, any> = {}) => ({ metrics: m, api_key_breakdown: keys });
    const half = { ...metrics, prompt_tokens: 500_000, completion_tokens: 250_000, total_tokens: 750_000, spend: 0.25 };
    const teamRates = { nemo: { inputPerM: 0.1, outputPerM: 0.4 } };
    const store = fakeStore({
      '/team/list':           () => [{ team_id: 'a', team_alias: 'alpha', models: ['nemo'], metadata: { tf: { tenant: true, rates: teamRates } } }],
      '/team/daily/activity': (req) => {
        const day = { date: '2026-12-02', metrics, breakdown: { entities: { a: { metrics } }, model_groups: { nemo: bucket(metrics, { k1: { metrics: half, metadata: { key_alias: 'prod' } }, k2: { metrics: half } }) }, api_keys: { k1: { metrics: half }, k2: { metrics: half } } } };

        // the per-tenant call carries team_ids
        expect(req.url.includes('team_ids=a') || !req.url.includes('team_ids')).toBe(true);

        return { results: [day] };
      },
      '/key/list':   () => ({ keys: [{ token: 'k1', team_id: 'a' }, { token: 'k2', team_id: 'a' }] }),
      '/model/info': () => ({ data: [{ model_name: 'nemo', litellm_params: { input_cost_per_token: 2e-7, output_cost_per_token: 6e-7 }, model_info: { id: 'm1' } }] }),
    });
    const d = await loadFactoryData(store, factory, 3, new Date('2026-12-03T10:00:00Z'));

    expect(d.tenants[0].allowedModels).toEqual(['nemo']);
    expect(d.tenants[0].rates).toEqual(teamRates);
    expect(d.tenants[0].window.spend).toBeCloseTo(0.3, 10);
    expect(d.usage.totals.spend).toBeCloseTo(0.3, 10);
    expect(d.usage.daily.find(x => x.date === '2026-12-02')!.spend).toBeCloseTo(0.3, 10);
    expect(d.keys.map(k => +k.windowSpend.toFixed(6))).toEqual([0.15, 0.15]);
    expect(store.calls.some(c => c.url.includes('team_ids=a'))).toBe(true);
  });

  it('setTenantOfferings writes the allowlist and keeps other metadata', async () => {
    let body: any;
    const store = fakeStore({
      '/team/info':   () => ({ team_info: { team_id: 'a', metadata: { tf: { tenant: true, accessCodeSha256: 'h', rates: { old: { inputPerM: 1, outputPerM: 1 } } }, other: 1 } } }),
      '/team/update': (req) => { body = req.data; return {}; },
    });

    await setTenantOfferings(store, factory, 'a', ['nemo'], { nemo: { inputPerM: 0.1, outputPerM: 0.4 }, bad: { inputPerM: -1, outputPerM: 1 } });
    expect(body).toEqual({ team_id: 'a', models: ['nemo'], metadata: { tf: { tenant: true, accessCodeSha256: 'h', rates: { nemo: { inputPerM: 0.1, outputPerM: 0.4 } } }, other: 1 } });

    await setTenantOfferings(store, factory, 'a', null, {});
    expect(body.models).toEqual([]);
    expect(body.metadata.tf.rates).toBeUndefined();
  });

  it('setTenantOfferings refuses teams that are not tenants', async () => {
    const store = fakeStore({ '/team/info': () => ({ team_info: { team_id: 'z', metadata: {} } }) });

    await expect(setTenantOfferings(store, factory, 'z', null, {})).rejects.toThrow(/Not a Token Factory tenant/);
  });
});

describe('publish', () => {
  const req = {
    id: 'glm-flash', displayName: 'GLM', engine: 'nim-pool', apiBase: 'http://glm.ns-models.svc.cluster.local:8000/v1', servedModel: 'zai-org/glm-5.3-flash', inputPerM: 0.3, outputPerM: 1.2, catalogRef: 'glm-5.3-flash',
  };

  it('adds a LiteLLM deployment with per-token prices', async () => {
    let body: any;
    const store = fakeStore({ '/model/info': () => ({ data: [] }), '/model/new': (r) => { body = r.data; return { model_id: 'x' }; } });

    await publishOffering(store, factory, req);
    expect(body).toEqual({
      model_name:     'glm-flash',
      litellm_params: { model: 'openai/zai-org/glm-5.3-flash', api_base: req.apiBase, api_key: 'none', input_cost_per_token: 3e-7, output_cost_per_token: 1.2e-6 },
      model_info:     { engine: 'nim-pool', display_name: 'GLM', tf_catalog: 'glm-5.3-flash' },
    });
  });

  it('validates the id, prices and duplicates', async () => {
    const store = fakeStore({ '/model/info': () => ({ data: [{ model_name: 'glm-flash', model_info: {} }] }) });

    await expect(publishOffering(store, factory, { ...req, id: 'Bad id' })).rejects.toThrow(/Offering id/);
    await expect(publishOffering(store, factory, { ...req, inputPerM: -1 })).rejects.toThrow(/Prices/);
    await expect(publishOffering(store, factory, req)).rejects.toThrow(/already has/);
  });

  it('unpublishes only runtime offerings', async () => {
    let body: any;
    const store = fakeStore({ '/model/delete': (r) => { body = r.data; return {}; } });
    const o = { id: 'glm-flash', modelId: 'm1', dbModel: true } as Offering;

    await unpublishOffering(store, factory, o);
    expect(body).toEqual({ id: 'm1' });
    await expect(unpublishOffering(store, factory, { ...o, dbModel: false })).rejects.toThrow(/Blueprint/);
  });
});

describe('catalog registration', () => {
  it('creates a labelled ConfigMap next to the engine', async () => {
    const store = fakeStore({});

    await registerCatalogEntry(store, {
      cluster: 'c-1', namespace: 'ns-models', name: 'glm-5.3-flash', displayName: 'GLM 5.3 Flash', engine: 'nim-pool', modality: 'chat', servedModel: 'zai-org/glm-5.3-flash', apiBase: 'http://glm:8000/v1', maxModelLen: 32768, vendor: 'Z.ai', description: '', ngcResource: 'nim/zai-org/glm-5.3-flash',
    }).catch(() => undefined);
    const call = store.calls.find(c => c.method === 'POST');

    expect(call.url).toBe('/k8s/clusters/c-1/api/v1/namespaces/ns-models/configmaps');
    expect(call.data.metadata).toEqual({
      name:   'tf-catalog-glm-5-3-flash',
      labels: {
        'token-factory.suse.com/catalog': 'platform', 'token-factory.suse.com/engine': 'nim-pool', 'token-factory.suse.com/registered-by': 'ui', 'token-factory.suse.com/vendor': 'nvidia',
      },
    });
    expect(call.data.data).toEqual({
      name: 'glm-5.3-flash', displayName: 'GLM 5.3 Flash', engine: 'nim-pool', modality: 'chat', servedModel: 'zai-org/glm-5.3-flash', apiBase: 'http://glm:8000/v1', maxModelLen: '32768', vendor: 'Z.ai', ngcResource: 'nim/zai-org/glm-5.3-flash',
    });
  });

  it('refuses to unregister Blueprint-managed entries', async () => {
    await expect(unregisterCatalogEntry(fakeStore({}), { managed: true } as CatalogEntry)).rejects.toThrow(/Blueprint/);
  });
});

describe('matchNgc', () => {
  const nim = (id: string): NgcModel => {
    const [, team, name] = id.split('/');

    return { id, publisherTeam: team, name } as NgcModel;
  };
  const models = ['nim/nvidia/nemotron-3.5-lightning-30b-a3b-pb7', 'nim/nvidia/nemotron-3.5-lightning-30b-a3b', 'nim/zai-org/glm-5'].map(nim);

  it('matches by served model prefix, preferring the base NIM', () => {
    expect(matchNgc(models, { servedModel: 'nvidia/nemotron-3.5-lightning' })?.id).toBe('nim/nvidia/nemotron-3.5-lightning-30b-a3b');
    expect(matchNgc(models, { servedModel: 'meta/llama' })).toBeNull();
    expect(matchNgc(models, { servedModel: 'no-slash' })).toBeNull();
  });

  it('uses the explicit ngcResource when set', () => {
    expect(matchNgc(models, { ngcResource: 'nim/zai-org/glm-5', servedModel: 'nvidia/nemotron-3.5-lightning' })?.id).toBe('nim/zai-org/glm-5');
  });
});

describe('tiers', () => {
  it('parses tiers.json, dropping invalid or duplicate entries', () => {
    const t = parseTiers(JSON.stringify([
      { name: 'enterprise', rpm: 240, tpm: 400000, monthlyTokenCap: 1e9, monthlyBudget: 500, priorityClass: 'tf-interactive' },
      { name: 'Bad Name', rpm: 1, tpm: 1 }, { name: 'zero', rpm: 0, tpm: 10 }, { name: 'enterprise', rpm: 1, tpm: 1 },
      { name: 'free', rpm: 5, tpm: 1000, monthlyBudget: -1, priorityClass: 'nope' },
    ]));

    expect(t.map(x => x.name)).toEqual(['enterprise', 'free']);
    expect(t[0]).toMatchObject({ monthlyTokenCap: 1e9, monthlyBudget: 500 });
    expect(t[1]).toMatchObject({ monthlyTokenCap: 0, monthlyBudget: null, priorityClass: 'tf-standard' });
  });

  it('falls back to the defaults on an empty or broken list', () => {
    expect(parseTiers('not json')).toEqual(TIERS);
    expect(parseTiers('[]')).toEqual(TIERS);
  });

  it('orders plans by monthly cap, no cap last', () => {
    const t = sortTiers([...TIERS, { ...TIERS[0], name: 'unlimited', monthlyTokenCap: 0 }, { ...TIERS[0], name: 'enterprise', monthlyTokenCap: 1e9 }]);

    expect(t.map(x => x.name)).toEqual(['batch', 'standard', 'interactive', 'enterprise', 'unlimited']);
  });

  it('moves a tenant: team cap, budget and tier, then the tier limits on its keys', async () => {
    const team = { team_id: 't1', metadata: { tf: { tenant: true, defaultTier: 'standard', monthlyTokenCap: 1e8, rates: { m: { inputPerM: 1, outputPerM: 2 } } } } };
    const updates: any[] = [];
    const store = fakeStore({
      '/team/info':   () => ({ team_info: JSON.parse(JSON.stringify(team)) }),
      '/team/update': (req) => { updates.push(req.data); return {}; },
      '/key/list':    () => ({ keys: [{ token: 'h1', team_id: 't1', metadata: { tf_tier: 'standard' } }, { token: 'h2', team_id: 'other' }] }),
      '/key/info':    () => ({ info: { metadata: { tf_tier: 'standard', tf_created_by: 'portal' } } }),
      '/key/update':  (req) => { updates.push(req.data); return {}; },
    });
    const tier = { name: 'enterprise', rpm: 240, tpm: 400000, monthlyTokenCap: 1e9, monthlyBudget: 500, priorityClass: 'tf-interactive' };
    const n = await changeTenantTier(store, factory, 't1', { tier, monthlyTokenCap: 1e9, monthlyBudget: 500, applyToKeys: true });

    expect(n).toBe(1);
    expect(updates[0]).toMatchObject({ team_id: 't1', max_budget: 500, budget_duration: '1mo' });
    expect(updates[0].metadata.tf).toMatchObject({ defaultTier: 'enterprise', monthlyTokenCap: 1e9, rates: { m: { inputPerM: 1, outputPerM: 2 } } });
    expect(updates[1]).toEqual({ key: 'h1', rpm_limit: 240, tpm_limit: 400000, metadata: { tf_tier: 'enterprise', tf_created_by: 'portal' } });
  });
});
