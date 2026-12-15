import { describe, it, expect } from 'vitest';
import { quantOf, pickQuant, parseHfModel, recommend, memoryEstimateGiB, inspectForLab } from '../hf-inspect';

// Hub API shapes as returned on 2026-10-05
const flash = { gated: false, cardData: { license: 'other' }, tags: ['custom_code'], config: { architectures: ['NemotronFlashForCausalLM'], model_type: 'nemotron_flash', auto_map: { AutoModelForCausalLM: 'x' } }, safetensors: { total: 965389440 }, siblings: [{ rfilename: 'model.safetensors' }] };
const ace = { gated: false, cardData: { license: 'cc-by-nc-4.0' }, tags: [], config: { architectures: ['Qwen2ForCausalLM'], model_type: 'qwen2' }, safetensors: { total: 1777088000 }, siblings: [{ rfilename: 'model.safetensors' }] };
const aceGguf = { cardData: { license: 'cc-by-nc-4.0' }, siblings: ['IQ2_M', 'Q2_K', 'Q4_K_M', 'Q8_0'].map(q => ({ rfilename: `nvidia_AceInstruct-1.5B-${ q }.gguf` })) };

describe('GGUF quantizations', () => {
  it('reads and prefers Q4_K_M', () => {
    expect(quantOf('nvidia_AceInstruct-1.5B-Q4_K_M.gguf')).toBe('Q4_K_M');
    expect(quantOf('AceInstruct-1.5B.IQ4_XS.gguf')).toBe('IQ4_XS');
    expect(quantOf('model.f16.gguf')).toBe('F16');
    expect(pickQuant(aceGguf.siblings.map(s => s.rfilename))).toBe('Q4_K_M');
  });
});

describe('recommend', () => {
  it('says Nemotron-Flash-1B cannot run on the CPU lab', () => {
    const r = recommend(parseHfModel('nvidia/Nemotron-Flash-1B', flash));
    expect(r.engine).toBeNull();
    expect(r.reason).toMatch(/custom code \(nemotron_flash\)/);
    expect(r.reason).toMatch(/GPU/);
  });

  it('offers a community GGUF build when the original cannot run', () => {
    const r = recommend(parseHfModel('nvidia/Nemotron-Flash-1B', flash), [{ repo: 'someone/Nemotron-Flash-1B-GGUF', downloads: 10 }]);
    expect(r.engine).toBe('llamacpp');
    expect(r.repo).toBe('someone/Nemotron-Flash-1B-GGUF');
  });

  it('points AceInstruct (Qwen2 safetensors) at a GGUF build and flags the NC license', () => {
    const r = recommend(parseHfModel('nvidia/AceInstruct-1.5B', ace), [{ repo: 'bartowski/nvidia_AceInstruct-1.5B-GGUF', downloads: 1612 }]);
    expect(r).toMatchObject({ engine: 'llamacpp', repo: 'bartowski/nvidia_AceInstruct-1.5B-GGUF' });
    expect(r.reason).toMatch(/no GGUF files \(Qwen2ForCausalLM safetensors\)/);
    expect(r.warnings).toEqual(['License cc-by-nc-4.0: non-commercial use only.']);
    expect(recommend(parseHfModel('nvidia/AceInstruct-1.5B', ace)).engine).toBeNull();
  });

  it('serves a GGUF repo with llama.cpp at Q4_K_M', () => {
    const r = recommend(parseHfModel('bartowski/nvidia_AceInstruct-1.5B-GGUF', aceGguf));
    expect(r).toMatchObject({ engine: 'llamacpp', repo: 'bartowski/nvidia_AceInstruct-1.5B-GGUF', quant: 'Q4_K_M' });
  });

  it('estimates memory', () => {
    expect(memoryEstimateGiB(1777088000, false)).toBe(3.4);
    expect(memoryEstimateGiB(undefined, true)).toBeUndefined();
  });
});

describe('inspectForLab', () => {
  it('reads the repo, finds a GGUF build and picks its quantization', async() => {
    const fetcher = async(url: string) => {
      const json = url.includes('search=') ? [{ id: 'bartowski/x-GGUF', downloads: 5 }] : url.endsWith('bartowski/x-GGUF') ? aceGguf : flash;

      return new Response(JSON.stringify(json), { status: 200 });
    };
    const { recommendation } = await inspectForLab('nvidia/Nemotron-Flash-1B', fetcher as any);
    expect(recommendation).toMatchObject({ engine: 'llamacpp', repo: 'bartowski/x-GGUF', quant: 'Q4_K_M' });
  });

  it('reports a missing repo', async() => {
    await expect(inspectForLab('nope/nope', (async() => new Response('{}', { status: 404 })) as any)).rejects.toThrow(/not found/);
  });
});
