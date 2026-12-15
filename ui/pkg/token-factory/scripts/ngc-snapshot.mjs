#!/usr/bin/env node
// Snapshot of the public NGC catalog, model NIMs only (nim/<publisher-team>/<model>), for the
// Token Factory catalog showcase. Public, unauthenticated API; no credentials are used.
//   node pkg/token-factory/scripts/ngc-snapshot.mjs > pkg/token-factory/data/ngc-nim-models.json
/* eslint-env node */
/* global fetch, process */
const API = 'https://api.ngc.nvidia.com/v2/search/catalog/resources/CONTAINER';
const NOT_MODELS = /(operator|proxy|cache|microservice|^nemo-|customizer|evaluator|guardrail|data-store|entity-store|deployment|toolkit|sdk|workbench|base|utils?$|llm-nim$|^nim-llm$|^llm$)/i;

const kind = (name, desc) => {
  const s = `${ name } ${ desc }`.toLowerCase();

  if (/rerank/.test(s)) return 'Reranking';
  if (/embed/.test(s)) return 'Embedding';
  if (/(alphafold|openfold|esm|molmim|diffdock|genmol|proteinmpnn|rfdiffusion|evo2|boltz|msa-search|vista-3d|maisi)/.test(s)) return 'Biology & health';
  if (/(asr|parakeet|canary|whisper|riva|tts|magpie|fastpitch|audio2face|speech|maxine|studiovoice|bnr)/.test(s)) return 'Speech & audio';
  if (/(detection|deepfake)/.test(s)) return 'Vision';
  if (/(flux|sdxl|stable-diffusion|trellis|image generation|edify|cosmos-predict|cosmos-transfer|-image\b|image-edit)/.test(s)) return 'Image & video generation';
  if (/(vlm|vision|-vl\b|-vl-|cosmos-reason|paligemma|neva|vila|ocdrnet|nemoretriever-(page|graphic|table)|ocr|nv-dinov|grounding|detection|deepfake)/.test(s)) return 'Vision';
  if (/(safety|guard|content-safety|jailbreak|topic-control|pii)/.test(s)) return 'Safety';

  return 'Language';
};

const out = new Map();

for (let page = 0; page < 40; page++) {
  const q = encodeURIComponent(JSON.stringify({ query: '', orderBy: [{ field: 'weightPopular', value: 'DESC' }], page, pageSize: 100 }));
  const res = await fetch(`${ API }?q=${ q }`);

  if (!res.ok) throw new Error(`NGC ${ res.status }`);
  const d = await res.json();
  const items = (d.results || []).flatMap(g => g.resources || []);

  for (const r of items) {
    const id = r.resourceId || '';
    const [org, team, name] = id.split('/');

    if (org !== 'nim' || !team || !name || NOT_MODELS.test(name) || out.has(id)) continue;
    const attrs = Object.fromEntries((r.attributes || []).map(a => [a.key, a.value]));
    const labels = Object.fromEntries((r.labels || []).map(l => [l.key, l.values || []]));
    const desc = (r.description || '').replace(/\s+/g, ' ').trim();

    out.set(id, {
      id,
      publisherTeam: team,
      name,
      displayName:  r.displayName || name,
      publisher:    (labels.publisher || [])[0] || team,
      description:  desc.length > 400 ? `${ desc.slice(0, 397) }…` : desc,
      kind:         kind(name, desc),
      latestTag:    attrs.latestTag || '',
      sizeBytes:    Number(attrs.size) || 0,
      multiarch:    (labels.system || []).includes('containers:multiarch'),
      nvaie:        (labels.general || []).includes('NVIDIA AI Enterprise Supported') || (labels.productNames || []).includes('nv-ai-enterprise'),
      updated:      r.dateModified || '',
      popularity:   Number(r.weightPopular) || 0,
    });
  }
  if (page + 1 >= (d.resultPageTotal || 0)) break;
}

const models = [...out.values()].sort((a, b) => b.popularity - a.popularity);

process.stdout.write(`${ JSON.stringify({ source: 'catalog.ngc.nvidia.com (public search API)', snapshot: new Date().toISOString().slice(0, 10), count: models.length, models }, null, 1) }\n`);
