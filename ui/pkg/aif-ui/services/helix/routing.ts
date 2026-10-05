// Switchyard routers: Helix VirtualModels whose request middleware is the
// bundled `nemo-switchyard` plugin. One router name sends each request to one
// of its models, wherever they run (central or a runtime cluster). The bundled
// plugin offers only `random_routing`; smart strategies need a newer Switchyard.
import { helixFetch, type HelixInstance } from './helix-client';
import type { HelixVirtualModel } from './models';

export const SWITCHYARD = 'nemo-switchyard';

const gateway = (ws: string) => `/apis/inference-gateway/v2/workspaces/${ encodeURIComponent(ws) }`;

export interface RouterForm {
  name:              string;
  description:       string;
  strong:            string; // workspace/model
  weak:              string;
  strongProbability: number; // 0..1
}

export interface RouterSummary {
  strong:            string;
  weak:              string;
  strongProbability: number;
  strategy:          string;
}

export function isRouter(vm: HelixVirtualModel): boolean {
  return (vm.request_middleware || []).some(m => m.name === SWITCHYARD);
}

export function routerSummary(vm: HelixVirtualModel): RouterSummary | null {
  const m = (vm.request_middleware || []).find(x => x.name === SWITCHYARD);
  if (!m) return null;
  const c = m.config || {};

  return { strong: c.strong?.model || '', weak: c.weak?.model || '', strongProbability: Number(c.strong_probability ?? 0.5), strategy: m.config_type || 'random_routing' };
}

export function routerProblem(f: RouterForm, existing: string[] = []): string | null {
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(f.name)) return 'Name: lowercase letters, digits and -, starting and ending with a letter or digit.';
  if (existing.includes(f.name)) return `A virtual model named ${ f.name } already exists.`;
  if (!f.strong || !f.weak) return 'Pick both models.';
  if (f.strong === f.weak) return 'Pick two different models.';
  if (!(f.strongProbability >= 0 && f.strongProbability <= 1)) return 'The share must be between 0 and 100%.';

  return null;
}

export function buildRouterRequest(f: RouterForm): Record<string, unknown> {
  return {
    name:               f.name,
    ...(f.description.trim() ? { description: f.description.trim() } : {}),
    request_middleware: [{
      name:        SWITCHYARD,
      config_type: 'random_routing',
      config:      { strong: { model: f.strong }, weak: { model: f.weak }, strong_probability: Math.round(f.strongProbability * 100) / 100 },
    }],
  };
}

export function createRouter(inst: HelixInstance, ws: string, f: RouterForm): Promise<HelixVirtualModel> {
  return helixFetch<HelixVirtualModel>(inst, `${ gateway(ws) }/virtual-models`, { method: 'POST', body: JSON.stringify(buildRouterRequest(f)) });
}

export function deleteRouter(inst: HelixInstance, ws: string, name: string): Promise<void> {
  return helixFetch<void>(inst, `${ gateway(ws) }/virtual-models/${ encodeURIComponent(name) }`, { method: 'DELETE' });
}

export interface RouterProbe {
  model:   string; // the model that answered (response `model` field)
  ms:      number;
  error?:  string;
}

/** Sends one short request through the router and reports which model answered. */
export async function probeRouter(inst: HelixInstance, ws: string, router: string): Promise<RouterProbe> {
  const t0 = Date.now();
  try {
    const res = await helixFetch<{ model?: string }>(inst, `${ gateway(ws) }/openai/-/v1/chat/completions`, {
      method: 'POST',
      body:   JSON.stringify({ model: `${ ws }/${ router }`, messages: [{ role: 'user', content: 'Reply with one word: ok' }], max_tokens: 5 }),
    });

    return { model: res?.model || '?', ms: Date.now() - t0 };
  } catch (e: any) {
    return { model: '', ms: Date.now() - t0, error: e?.message || String(e) };
  }
}

/** Requests per answering model. */
export function probeCounts(probes: RouterProbe[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of probes) {
    const k = p.error ? 'error' : p.model;
    out[k] = (out[k] || 0) + 1;
  }

  return out;
}
