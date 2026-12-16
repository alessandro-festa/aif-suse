// Parsers for AMD's aim-build repository, shared by gen-amd-aim-models.mjs and the unit tests.
//   - docs/latest_aims.md: one Markdown table per section (Instinct, EPYC, Radeon),
//     rows "|#|Model|Docker Pull / Notes|HF Token|".
//   - profile files assets/<family dir>/[model/]<org>/<model>/profiles/<engine>-<gpu>-<precision>-tp<n>-<metric>[-…].yaml

const SECTIONS = { instinct: 'instinct', epyc: 'epyc', radeon: 'radeon' };
const SCIENCE_IMAGE = /^amdenterpriseai\/aim-instinct-(model|target)-/;

/** Rows of latest_aims.md: { section, model, image, tag, notes, hfTokenRequired }. Base images (model "-") are skipped. */
export function parseLatestAims(md) {
  const rows = [];
  let section = '';

  for (const raw of String(md || '').split(/\r?\n/)) {
    const line = raw.trim();
    const h = line.match(/^##\s+(.+?)\s*$/);

    if (h) {
      section = SECTIONS[h[1].toLowerCase()] || '';
      continue;
    }
    if (!section || !line.startsWith('|')) continue;
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());

    if (cells.length < 4 || !/^\d+$/.test(cells[0])) continue; // header and separator rows
    const [, model, notes, hf] = cells;
    const pull = notes.match(/docker pull\s+(\S+)/i);

    if (!model || model === '-' || !pull) continue;
    const ref = pull[1].replace(/^docker\.io\//, '');
    const at = ref.lastIndexOf(':');
    const repo = at > 0 ? ref.slice(0, at) : ref;
    const tag = at > 0 ? ref.slice(at + 1) : 'latest';

    rows.push({
      section, model, image: repo, tag, notes: notes.replace(/docker pull\s+\S+/i, '').trim(), hfTokenRequired: /^true$/i.test(hf),
    });
  }

  return rows;
}

const PROFILE = /^([a-z][a-z_]*)-([a-z0-9_]+)-([a-z0-9]+)-tp(\d+)-([a-z]+)(?:-[^/]*)?\.ya?ml$/;

/** Parses a profile file name; null when it does not follow the naming scheme. */
export function parseProfileName(file) {
  const m = String(file).match(PROFILE);

  return m ? { engine: m[1], gpu: m[2], precision: m[3], tp: Number(m[4]), metric: m[5] } : null;
}

const famDir = family => (family === 'epyc' ? /^epyc$/ : family === 'radeon' ? /^radeon$/ : /^instinct/);

/** GPU label from a profile token: mi300x → MI300X, epyc_9965 → EPYC 9965, r9700 → Radeon R9700. */
export function gpuLabel(gpu) {
  if (gpu.startsWith('epyc_')) {
    const rest = gpu.slice(5);

    return `EPYC ${ /^zen/.test(rest) ? `Zen ${ rest.slice(3) }` : rest.toUpperCase() }`;
  }
  if (/^[rw]\d+/.test(gpu)) return `Radeon ${ gpu.toUpperCase() }`;

  return gpu.toUpperCase();
}

/** Supported GPUs, precisions, engines and tensor-parallel sizes of a model, from the repository tree paths. */
export function profilesFor(paths, family, model) {
  const [org, ...rest] = model.split('/');
  const name = rest.join('/');
  const dir = famDir(family);
  const gpus = new Set(), precisions = new Set(), engines = new Set(), tp = new Set();

  for (const p of paths) {
    const parts = p.split('/');

    if (parts[0] !== 'assets' || !dir.test(parts[1] || '')) continue;
    let i = 2;

    if (parts[i] === 'model') i++;
    if (parts[i] !== org || parts[i + 1] !== name || parts[i + 2] !== 'profiles') continue;
    const prof = parseProfileName(parts[parts.length - 1]);

    if (!prof) continue;
    gpus.add(prof.gpu);
    precisions.add(prof.precision);
    engines.add(prof.engine);
    tp.add(prof.tp);
  }

  return {
    gpus:           [...gpus].sort().map(gpuLabel),
    precisions:     [...precisions].sort(),
    engines:        [...engines].sort(),
    tensorParallel: [...tp].sort((a, b) => a - b),
  };
}

export function aimKind(model) {
  const s = model.toLowerCase();

  if (/(embed|dinov2)/.test(s)) return 'Embedding';
  if (/(whisper|asr|tts|speech)/.test(s)) return 'Speech & audio';
  if (/(t2v|diffusers|flux|stable-diffusion|wan2)/.test(s)) return 'Image & video generation';
  if (/(-vl-|-vl$|vision|3n-)/.test(s)) return 'Vision';
  if (/(esm|proteinmpnn|boltz|openfold|freebindcraft|saprot|semlaflow|reinvent|molformer|mattergen|mattersim|monai|optimus|gromacs|aifs|gencast|aurora|corrdiff|stormcast|orbit)/.test(s)) return 'Science';

  return 'Language';
}

const FAMILY_TEXT = {
  instinct: 'AMD Instinct GPUs with ROCm',
  science:  'AMD Instinct GPUs with ROCm (science and healthcare)',
  epyc:     'AMD EPYC CPUs',
  radeon:   'AMD Radeon GPUs with ROCm',
};

/** One catalog entry, shaped close to the NGC snapshot entries. */
export function toAimModel(row, paths = []) {
  const kind = aimKind(row.model);
  const family = row.section === 'instinct' && SCIENCE_IMAGE.test(row.image) && kind !== 'Image & video generation' ? 'science' : row.section;
  const [org, ...rest] = row.model.split('/');
  const name = rest.join('/') || org;

  return {
    id:              row.image.replace(/^amdenterpriseai\//, ''),
    model:           row.model,
    name,
    displayName:     name,
    publisher:       org,
    org,
    description:     `${ row.model } packaged as an AMD Inference Microservice (AIM) for ${ FAMILY_TEXT[family] }.${ row.notes ? ` ${ row.notes }` : '' }`,
    kind,
    family,
    image:           `docker.io/${ row.image }:${ row.tag }`,
    latestTag:       row.tag,
    preview:         /preview/i.test(row.tag),
    hfTokenRequired: row.hfTokenRequired,
    ...profilesFor(paths, family === 'science' ? 'instinct' : family, row.model),
  };
}
