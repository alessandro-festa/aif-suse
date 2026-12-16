// AMD Inference Microservices (AIM) catalog (data/amd-aim-models.json, made by scripts/gen-amd-aim-models.mjs
// from AMD's aim-build repository). Showcase only: the cards are not deployable from the UI.

export type AimFamily = 'instinct' | 'epyc' | 'radeon' | 'science';

export interface AimModel {
  /** Image repository name, e.g. aim-qwen-qwen3-32b (unique across families). */
  id:              string;
  /** Hugging Face model id, e.g. Qwen/Qwen3-32B */
  model:           string;
  name:            string;
  displayName:     string;
  publisher:       string;
  org:             string;
  description:     string;
  kind:            string;
  family:          AimFamily;
  /** Full image reference, docker.io/amdenterpriseai/<id>:<tag> */
  image:           string;
  latestTag:       string;
  preview:         boolean;
  hfTokenRequired: boolean;
  gpus:            string[];
  precisions:      string[];
  engines:         string[];
  tensorParallel:  number[];
}

export const AIM_BUILD_URL = 'https://github.com/amd-enterprise-ai/aim-build';

export const AIM_FAMILY_LABEL: Record<AimFamily, string> = {
  instinct: 'AMD Instinct', science: 'AMD Instinct · science', epyc: 'AMD EPYC', radeon: 'AMD Radeon',
};

export const hfUrl = (m: Pick<AimModel, 'model'>) => `https://huggingface.co/${ m.model }`;

/** Where the AIM runs, for the detail drawer. */
export function aimRunsOn(m: Pick<AimModel, 'family'>): string {
  if (m.family === 'epyc') return 'Run on AMD EPYC CPUs';
  if (m.family === 'radeon') return 'Run on AMD Radeon with ROCm';

  return 'Run on AMD Instinct with ROCm';
}

/**
 * Finds the AIM behind a catalog entry: the explicit aimImage field (image or id), else by Hugging Face id
 * (served model "Qwen/Qwen3-32B"). Instinct images win over EPYC/Radeon builds of the same model.
 */
export function matchAim(models: AimModel[], data: { aimImage?: string; servedModel?: string }): AimModel | null {
  if (data.aimImage) {
    const id = data.aimImage.replace(/^docker\.io\//, '').replace(/^amdenterpriseai\//, '').split(':')[0];

    return models.find(m => m.id === id) || null;
  }
  const served = (data.servedModel || '').toLowerCase();

  if (!served.includes('/')) return null;
  const rank = (m: AimModel) => ['instinct', 'science', 'radeon', 'epyc'].indexOf(m.family);

  return models.filter(m => m.model.toLowerCase() === served).sort((a, b) => rank(a) - rank(b))[0] || null;
}
