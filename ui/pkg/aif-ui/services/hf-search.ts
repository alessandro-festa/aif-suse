import type { TokenFactoryEngine } from '../types/token-factory-types';
import { searchHuggingFaceModels, getHuggingFaceQuants } from '../utils/operator-api';

/**
 * Live model search against the HuggingFace Hub, proxied by the operator.
 *
 * The bundled Models catalog lists safetensors repositories, which llama.cpp
 * cannot load — and the GGUF republication of a model usually sits under a
 * different owner, so no naming rule finds it. The operator therefore searches
 * the Hub with the library filter the chosen engine implies.
 *
 * Neither function throws: an unreachable Hub (airgap, rate limit, outage)
 * degrades to "no suggestions" and the wizard keeps working off the bundled
 * catalog, the same way fetchModelsCatalog falls back to its snapshot.
 */

export interface HfModelHit {
  id: string;
  downloads: number;
  likes: number;
  pipelineTag?: string;
}

export async function searchHfModels(q: string, engine: TokenFactoryEngine): Promise<HfModelHit[]> {
  if (!q.trim()) return [];
  try {
    const data = await searchHuggingFaceModels(q, engine);
    return Array.isArray(data) ? data as HfModelHit[] : [];
  } catch (err) {
    console.warn('[SUSE-AI] HuggingFace search unavailable', err);
    return [];
  }
}

/**
 * The quantisations a GGUF repository publishes, e.g. ["Q4_K_M", "Q8_0"].
 *
 * Returns null when the lookup itself failed, which is not the same as an
 * empty list: the wizard requires an explicit quant when the repo publishes
 * any, reports a repo that publishes none as unservable, and falls back to
 * llama.cpp's own default only when HuggingFace could not be reached at all.
 */
export async function fetchGgufQuants(repo: string): Promise<string[] | null> {
  if (!repo.includes('/')) return [];
  try {
    const data = await getHuggingFaceQuants(repo);
    return Array.isArray(data) ? data as string[] : [];
  } catch (err) {
    console.warn('[SUSE-AI] HuggingFace quant lookup unavailable', err);
    return null;
  }
}
