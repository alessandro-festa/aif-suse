import { describe, expect, it, vi } from 'vitest';
import {
  hashAccessCode, newAccessCode, loadFactoryData, createTenant, ratedCost, setTenantOfferings, publishOffering, unpublishOffering, componentValuesWithoutModel, effectiveModelList,
  registerCatalogEntry, unregisterCatalogEntry, parseTiers, sortTiers, changeTenantTier, TIERS, type Factory, type Offering, type CatalogEntry,
  routedModelOf, routedDecisionOf, effectiveModelOf, loadLiveMinutes, loadRouterUsage, modelsOf, UNRECORDED_ROUTE, ROUTER_MAX_PAGES,
} from '../services/token-factory';
import { modelColors } from '../utils/format';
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

describe('semantic router usage', () => {
  const row = (o: Record<string, any>) => ({
    model_group: 'auto', team_id: 'a', prompt_tokens: 10, completion_tokens: 90, total_tokens: 100, spend: 0.001, status: 'success', startTime: '2026-12-16T10:05:12.000+00:00', ...o,
  });
  const routed = (model: string, decision: string, o: Record<string, any> = {}) => row({ metadata: { spend_logs_metadata: { tf_routed_model: model, tf_routed_decision: decision } }, ...o });

  it('reads the routed model and decision, and the effective model of a row', () => {
    const r = routed('qwen3-4b', 'general-chat');

    expect(routedModelOf(r)).toBe('qwen3-4b');
    expect(routedDecisionOf(r)).toBe('general-chat');
    expect(effectiveModelOf(r)).toBe('qwen3-4b');
    // metadata stored as a JSON string
    expect(routedModelOf({ metadata: JSON.stringify({ spend_logs_metadata: { tf_routed_model: 'nemo' } }) })).toBe('nemo');
    expect(effectiveModelOf(row({ metadata: { spend_logs_metadata: null } }))).toBe(UNRECORDED_ROUTE);
    expect(effectiveModelOf(row({ model_group: 'nemotron-nano' }))).toBe('nemotron-nano');
    expect(routedModelOf({})).toBe('');
  });

  it('splits live minutes by effective model', async () => {
    const store = fakeStore({
      '/spend/logs/ui': () => ({
        data: [
          routed('qwen3-4b', 'general-chat'), routed('nemotron-3.5-lightning', 'stem-reasoning', { total_tokens: 300 }),
          row({}), row({ model_group: 'nemo', status: 'failure', startTime: '2026-12-16T10:06:00.000+00:00' }),
        ],
        total_pages: 1,
      }),
    });
    const pts = await loadLiveMinutes(store, factory, 5, new Date('2026-12-16T10:07:30Z'));
    const p = pts.find(x => x.date === '2026-12-16T10:05')!;

    expect(pts).toHaveLength(5);
    expect(p.totalTokens).toBe(500);
    expect(p.requests).toBe(3);
    expect(Object.keys(p.byModel).sort()).toEqual([UNRECORDED_ROUTE, 'nemotron-3.5-lightning', 'qwen3-4b'].sort());
    expect(p.byModel['nemotron-3.5-lightning'].totalTokens).toBe(300);
    expect(pts.find(x => x.date === '2026-12-16T10:06')!.byModel.nemo.failedRequests).toBe(1);
    // busiest first, ties by name
    expect(modelsOf(pts)).toEqual(['nemotron-3.5-lightning', UNRECORDED_ROUTE, 'nemo', 'qwen3-4b']);
  });

  it('aggregates routed models, rules, tenants and days from model_group=auto rows', async () => {
    const queries: any[] = [];
    const store = fakeStore({
      '/spend/logs/ui': (req) => {
        queries.push(new URLSearchParams(req.url.split('?')[1]));

        return {
          data: [
            routed('qwen3-4b', 'general-chat'),
            routed('qwen3-4b', 'general-chat', { team_id: 'z', startTime: '2026-12-15T09:00:00Z' }),
            routed('nemotron-3.5-lightning', 'stem-reasoning', { total_tokens: 600 }),
            routed('qwen3-4b', '', { team_id: 'a' }),
            row({ startTime: '2026-12-14T08:00:00Z' }),
            row({ startTime: '2026-11-01T08:00:00Z' }), // before the window
          ],
          total_pages: 1,
        };
      },
    });
    const u = await loadRouterUsage(store, factory, 3, new Date('2026-12-16T12:00:00Z'), [{ id: 'a', displayName: 'Alpha' }]);

    expect(queries[0].get('model_group')).toBe('auto');
    expect(queries[0].get('start_date')).toBe('2026-12-14 00:00:00');
    expect(u.totals.requests).toBe(5);
    expect(u.unrecorded).toBe(1);
    expect(u.truncated).toBe(false);
    expect(u.models).toEqual(['qwen3-4b', 'nemotron-3.5-lightning', UNRECORDED_ROUTE]);
    expect(u.byModel[0]).toMatchObject({ model: 'qwen3-4b', requests: 3, totalTokens: 300, recorded: true });
    expect(u.byModel[0].requestShare).toBeCloseTo(0.6);
    expect(u.byModel[1].tokenShare).toBeCloseTo(600 / 1000);
    expect(u.byDecision).toEqual([
      { decision: 'general-chat', model: 'qwen3-4b', requests: 2, totalTokens: 200 },
      { decision: '(default)', model: 'qwen3-4b', requests: 1, totalTokens: 100 },
      { decision: 'stem-reasoning', model: 'nemotron-3.5-lightning', requests: 1, totalTokens: 600 },
    ]);
    expect(u.byTenant.map(t => [t.label, t.totals.requests])).toEqual([['Alpha', 4], ['Not a tenant', 1]]);
    expect(u.byTenant[0].byModel['qwen3-4b'].requests).toBe(2);
    expect(u.daily.map(d => d.date)).toEqual(['2026-12-14', '2026-12-15', '2026-12-16']);
    expect(u.daily[0].byModel[UNRECORDED_ROUTE].requests).toBe(1);
    expect(u.daily[2].byModel['nemotron-3.5-lightning'].totalTokens).toBe(600);
  });

  it('caps the pages and reports truncation; reads tenant names from /team/list', async () => {
    let calls = 0;
    const store = fakeStore({
      '/spend/logs/ui': () => {
        calls++;

        return { data: [routed('qwen3-4b', 'general-chat', { startTime: '2026-12-16T10:00:00Z' })], total_pages: 999 };
      },
      '/team/list': () => [{ team_id: 'a', team_alias: 'alpha', metadata: { tf: { tenant: true, displayName: 'Alpha' } } }],
    });
    const u = await loadRouterUsage(store, factory, 1, new Date('2026-12-16T12:00:00Z'));

    expect(calls).toBe(ROUTER_MAX_PAGES);
    expect(u.truncated).toBe(true);
    expect(u.byTenant[0].label).toBe('Alpha');
  });

  it('works for a factory without router traffic', async () => {
    const store = fakeStore({ '/spend/logs/ui': () => ({ data: [], total_pages: 0 }) });
    const u = await loadRouterUsage(store, factory, 7, new Date('2026-12-16T12:00:00Z'), []);

    expect(u.totals.requests).toBe(0);
    expect(u.byModel).toEqual([]);
    expect(u.daily).toHaveLength(7);
  });

  it('gives each model a stable colour by name, grey for unrecorded', () => {
    const a = modelColors(['qwen3-4b', 'nemotron-3.5-lightning', UNRECORDED_ROUTE]);
    const b = modelColors([UNRECORDED_ROUTE, 'nemotron-3.5-lightning', 'qwen3-4b']);

    expect(a).toEqual(b);
    expect(a['nemotron-3.5-lightning']).toBe('var(--tf-s1)');
    expect(a['qwen3-4b']).toBe('var(--tf-s2)');
    expect(a[UNRECORDED_ROUTE]).toBe('var(--tf-unrecorded)');
  });
});

describe('removing Blueprint-values offerings', () => {
  const bp = { spec: { components: [{ chartName: 'litellm', values: { proxy_config: { model_list: [{ model_name: 'nemotron' }, { model_name: 'qwen' }] } } }] } };
  const ingress = { enabled: true, hosts: [{ host: 'x' }] };
  const w = (cv: any[] = []) => ({ metadata: { name: 'f', namespace: 'tf-f' }, spec: { source: { sourceType: 'Blueprint' }, componentValues: cv } }) as any;

  it('falls back to the Blueprint list and keeps other litellm values', () => {
    const cv = componentValuesWithoutModel(w([{ componentName: 'litellm', values: { ingress } }]), bp, 'nemotron');

    expect(cv).toHaveLength(1);
    expect(cv[0].values?.ingress).toEqual(ingress);
    expect(cv[0].values?.proxy_config.model_list.map((m: any) => m.model_name)).toEqual(['qwen']);
  });

  it('uses an existing override and allows an empty list', () => {
    const w1 = w([{ componentName: 'litellm', values: { proxy_config: { model_list: [{ model_name: 'qwen' }] } } }]);

    expect(effectiveModelList(w1, bp).map((m: any) => m.model_name)).toEqual(['qwen']);
    expect(componentValuesWithoutModel(w1, bp, 'qwen')[0].values?.proxy_config.model_list).toEqual([]);
  });

  it('adds a litellm entry when there is none and rejects unknown models', () => {
    const cv = componentValuesWithoutModel(w([{ componentName: 'other', values: {} }]), bp, 'qwen');

    expect(cv.map(c => c.componentName)).toEqual(['other', 'litellm']);
    expect(() => componentValuesWithoutModel(w(), bp, 'nope')).toThrow(/not in the factory/);
  });
});

describe('endpointReachableFrom (TF-SR-035)', () => {
  it('same cluster always; other clusters only with an external address', async() => {
    const { endpointReachableFrom } = await import('../services/token-factory');
    const e = (cluster: string, apiBase: string) => ({ cluster, data: { apiBase } });

    expect(endpointReachableFrom(e('c-1', 'http://x.ns-models.svc.cluster.local:8000/v1'), 'c-1')).toBe(true);
    expect(endpointReachableFrom(e('c-1', 'http://x.ns-models.svc.cluster.local:8000/v1'), 'c-2')).toBe(false);
    expect(endpointReachableFrom(e('c-1', 'http://x.ns-models.svc:8000/v1'), 'c-2')).toBe(false);
    expect(endpointReachableFrom(e('c-1', 'http://vllm-sr:8899/v1'), 'c-2')).toBe(false);
    expect(endpointReachableFrom(e('c-1', 'http://169.254.100.1:31434/v1'), 'c-2')).toBe(true);
    expect(endpointReachableFrom(e('c-1', 'https://models.example.com/v1'), 'c-2')).toBe(true);
    expect(endpointReachableFrom(e('c-1', ''), 'c-2')).toBe(false);
  });
});

describe('createFactory', () => {
  it('starts with no offerings (empty model_list) and tf-factory 0.2.0 by default', async() => {
    const { createFactory, TF_FACTORY_VERSION } = await import('../services/token-factory');
    const posts: any[] = [];
    const store = {
      dispatch: vi.fn(async(_a: string, p: any) => {
        if (p.method === 'POST') {
          posts.push(p);

          return p.url.includes('aiworkloads') ? null : {};
        }
        if (p.url.includes('/nodes')) return { items: [{ status: { addresses: [{ type: 'InternalIP', address: '10.0.0.5' }] } }] };

        return { items: [], data: [] };
      })
    };

    await createFactory(store, { name: 'new', displayName: 'New', cluster: 'c-1', version: TF_FACTORY_VERSION });
    const w = posts.find(p => p.url.includes('aiworkloads')).data;

    expect(TF_FACTORY_VERSION).toBe('0.2.0');
    expect(w.spec.source.blueprint.version).toBe('0.2.0');
    expect(w.spec.componentValues[0].values.proxy_config).toEqual({ model_list: [] });
    expect(w.spec.componentValues[0].values.ingress.hosts[0].host).toBe('new.10.0.0.5.sslip.io');
  });
});

describe('deleteFactory (cascade)', () => {
  const nf = () => Object.assign(new Error('nf'), { _status: 404 });
  const f = { name: 'shop', namespace: 'tf-shop', cluster: 'c-1' };

  function fakeStore() {
    const state = { workloads: ['shop', 'tf-router-shop'], ns: { 'c-1': true, local: true } as Record<string, boolean>, polls: 0 };
    const calls: string[] = [];
    const store = {
      dispatch: vi.fn(async(_a: string, p: any) => {
        const m = p.method || 'GET';

        calls.push(`${ m } ${ p.url }`);
        if (p.url.includes('/aiworkloads')) {
          if (m === 'DELETE') return {};
          // the finalizer takes one poll to remove everything
          if (calls.filter(c => c.startsWith('DELETE') && c.includes('aiworkloads')).length === 2 && state.polls++ > 0) state.workloads = [];

          return { items: state.workloads.map(n => ({ metadata: { name: n } })) };
        }
        const c = p.url.includes('/clusters/local/') ? 'local' : 'c-1';

        if (m === 'DELETE') {
          if (!state.ns[c]) throw nf();
          state.ns[c] = false;

          return {};
        }
        if (!state.ns[c]) throw nf();

        return {};
      })
    };

    return { store, calls, state };
  }

  it('deletes modules, then the gateway, waits, then both namespaces', async() => {
    const { deleteFactory } = await import('../services/token-factory');
    const { store, calls, state } = fakeStore();
    const seen: any[] = [];

    await deleteFactory(store, f, s => seen.push(s), { pollMs: 1, timeoutMs: 1000 });
    const deletes = calls.filter(c => c.startsWith('DELETE'));

    expect(deletes[0]).toContain('aiworkloads/tf-router-shop');
    expect(deletes[1]).toContain('aiworkloads/shop');
    expect(deletes[2]).toBe('DELETE /k8s/clusters/c-1/api/v1/namespaces/tf-shop');
    expect(deletes[3]).toBe('DELETE /k8s/clusters/local/api/v1/namespaces/tf-shop');
    expect(state.ns).toEqual({ 'c-1': false, local: false });
    expect(seen[seen.length - 1].map((s: any) => s.state)).toEqual(['done', 'done', 'done', 'done']);
  });

  it('can be run again after a partial delete', async() => {
    const { deleteFactory } = await import('../services/token-factory');
    const { store, state } = fakeStore();

    state.workloads = [];
    state.ns['c-1'] = false;
    let last: any[] = [];

    await deleteFactory(store, f, (s) => {
      last = s;
    }, { pollMs: 1, timeoutMs: 1000 });
    expect(last.map(s => s.detail)).toEqual(['none left', undefined, 'already gone', undefined]);
  });

  it('refuses namespaces that are not the factory\'s', async() => {
    const { deleteFactory } = await import('../services/token-factory');
    const store = { dispatch: vi.fn() };

    await expect(deleteFactory(store, { name: 'shop', namespace: 'ns-models', cluster: 'c-1' })).rejects.toThrow(/Refusing/);
    await expect(deleteFactory(store, { name: 'shop', namespace: 'tf-other', cluster: 'c-1' })).rejects.toThrow(/Refusing/);
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it('reports a stuck uninstall', async() => {
    const { deleteFactory } = await import('../services/token-factory');
    const store = { dispatch: vi.fn(async(_a: string, p: any) => (p.method === 'DELETE' ? {} : { items: [{ metadata: { name: 'shop' } }] })) };
    let last: any[] = [];

    await expect(deleteFactory(store, f, (s) => {
      last = s;
    }, { pollMs: 1, timeoutMs: 5 })).rejects.toThrow(/too long/);
    expect(last[1].state).toBe('error');
  });
});
