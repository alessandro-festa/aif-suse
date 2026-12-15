// Hugging Face pre-check (lab): before deploying a repo, read it through the
// public Hub API and say which engine can serve it on CPU, or why none can.
// Example: nvidia/Nemotron-Flash-1B is a custom hybrid architecture (remote
// code, CUDA kernels) with no GGUF, so nothing in the CPU lab serves it.
import type { Engine } from './deployments';

const HUB = 'https://huggingface.co/api/models';

export interface HfModelInfo {
  repo:        string;
  gated:       boolean;
  license?:    string;
  architectures: string[];
  modelType?:  string;
  customCode:  boolean;
  params?:     number;
  ggufFiles:   string[];
  safetensors: boolean;
}

export interface HfRecommendation {
  engine:    Engine | null;
  /** For llama.cpp: the repo and quantization to pull (may be a community GGUF build). */
  repo?:     string;
  quant?:    string;
  reason:    string;
  warnings:  string[];
  /** Community GGUF builds of a model that can't run as-is. */
  ggufBuilds: { repo: string; downloads: number }[];
}

const QUANT_PREFERENCE = ['Q4_K_M', 'Q4_K_S', 'Q5_K_M', 'Q4_0', 'Q8_0'];

/** The quantization in a GGUF file name, e.g. "nvidia_AceInstruct-1.5B-Q4_K_M.gguf" → "Q4_K_M". */
export function quantOf(file: string): string | null {
  const m = file.match(/[-._](I?Q\d_[A-Z0-9_]+|Q\d_\d|F16|BF16|F32)\.gguf$/i);

  return m ? m[1].toUpperCase() : null;
}

export function pickQuant(files: string[]): string | undefined {
  const quants = files.map(quantOf).filter((q): q is string => !!q);

  return QUANT_PREFERENCE.find(q => quants.includes(q)) || quants[0];
}

export function parseHfModel(repo: string, d: any): HfModelInfo {
  const files: string[] = (d?.siblings || []).map((s: any) => s.rfilename);
  const config = d?.config || {};
  const tags: string[] = d?.tags || [];

  return {
    repo,
    gated:         !!d?.gated,
    license:       d?.cardData?.license,
    architectures: config.architectures || [],
    modelType:     config.model_type,
    customCode:    !!config.auto_map || tags.includes('custom_code'),
    params:        d?.safetensors?.total,
    ggufFiles:     files.filter(f => f.endsWith('.gguf')),
    safetensors:   files.some(f => f.endsWith('.safetensors')),
  };
}

/** Memory a model needs to load, roughly: bf16 weights, or ~0.6 byte/param for a Q4 GGUF. */
export function memoryEstimateGiB(params: number | undefined, quantized: boolean): number | undefined {
  return params ? Math.ceil(((params * (quantized ? 0.6 : 2)) / 2 ** 30) * 10) / 10 : undefined;
}

export function recommend(info: HfModelInfo, ggufBuilds: { repo: string; downloads: number }[] = []): HfRecommendation {
  const warnings: string[] = [];
  if (info.gated) warnings.push('Gated repo: add an HF token secret.');
  if (info.license && /nc/i.test(info.license)) warnings.push(`License ${ info.license }: non-commercial use only.`);

  if (info.ggufFiles.length) {
    return { engine: 'llamacpp', repo: info.repo, quant: pickQuant(info.ggufFiles), reason: 'The repo has GGUF files: llama.cpp serves them on CPU.', warnings, ggufBuilds: [] };
  }
  const arch = info.architectures[0];
  // The CPU lab serves GGUF only (llama.cpp); safetensors need vLLM on a GPU.
  const why = info.customCode
    ? `It needs custom code (${ info.modelType || arch || 'unknown architecture' }); its kernels usually require a GPU.`
    : `It has no GGUF files${ arch ? ` (${ arch } safetensors)` : '' }; the CPU lab serves GGUF only.`;
  if (ggufBuilds.length) {
    return {
      engine: 'llamacpp', repo: ggufBuilds[0].repo, reason: `${ why } A community GGUF build exists: llama.cpp can serve that one instead.`, warnings, ggufBuilds,
    };
  }

  return { engine: null, reason: `${ why } No CPU engine in the lab can serve it; deploy it with vLLM on a GPU cluster.`, warnings, ggufBuilds };
}

export async function fetchHfModel(repo: string, fetcher: typeof fetch = fetch): Promise<HfModelInfo> {
  const res = await fetcher(`${ HUB }/${ repo.split('/').map(encodeURIComponent).join('/') }`);
  if (res.status === 404 || res.status === 401) throw new Error(`Hugging Face repo ${ repo } not found (or private).`);
  if (!res.ok) throw new Error(`Hugging Face: HTTP ${ res.status }`);

  return parseHfModel(repo, await res.json());
}

/** Community GGUF builds of a model, most downloaded first. */
export async function findGgufBuilds(repo: string, fetcher: typeof fetch = fetch): Promise<{ repo: string; downloads: number }[]> {
  const name = repo.split('/').pop() || repo;
  const res = await fetcher(`${ HUB }?search=${ encodeURIComponent(name) }&filter=gguf&sort=downloads&limit=5`);
  if (!res.ok) return [];
  const list: any[] = await res.json();

  return list.map(m => ({ repo: m.id as string, downloads: m.downloads || 0 })).filter(m => m.repo !== repo);
}

/** Inspect a repo and recommend how to serve it in the CPU lab. */
export async function inspectForLab(repo: string, fetcher: typeof fetch = fetch): Promise<{ info: HfModelInfo; recommendation: HfRecommendation; buildFiles?: string[] }> {
  const info = await fetchHfModel(repo, fetcher);
  const builds = info.ggufFiles.length ? [] : await findGgufBuilds(repo, fetcher).catch(() => []);
  const recommendation = recommend(info, builds);
  // For a community GGUF build, read its files to pick the quantization.
  if (recommendation.engine === 'llamacpp' && recommendation.repo !== repo) {
    const build = await fetchHfModel(recommendation.repo!, fetcher).catch(() => null);
    recommendation.quant = build ? pickQuant(build.ggufFiles) : undefined;

    return { info, recommendation, buildFiles: build?.ggufFiles };
  }

  return { info, recommendation };
}
