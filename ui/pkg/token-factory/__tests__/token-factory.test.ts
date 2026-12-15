import { describe, expect, it, vi } from 'vitest';
import { hashAccessCode, newAccessCode, loadFactoryData, createTenant, type Factory } from '../services/token-factory';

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
    const res = await createTenant(store, factory, { name: 'retail-bot', displayName: 'Retail', contact: '', defaultTier: 'nope', monthlyTokenCap: 1000, monthlyBudget: null });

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
