// NGC model NIM catalog snapshot (data/ngc-nim-models.json, made by scripts/ngc-snapshot.mjs).
// Showcase only: the cards are not deployable from the UI.

export interface NgcModel {
  /** NGC resource id, e.g. nim/nvidia/nemotron-3.5-lightning-30b-a3b */
  id:            string;
  publisherTeam: string;
  name:          string;
  displayName:   string;
  publisher:     string;
  description:   string;
  kind:          string;
  latestTag:     string;
  sizeBytes:     number;
  multiarch:     boolean;
  nvaie:         boolean;
  updated:       string;
  popularity:    number;
}

/**
 * Finds the NGC NIM behind a catalog entry: the explicit ngcResource field, else by name.
 * Served model "nvidia/nemotron-3.5-lightning" matches NIM "nim/nvidia/nemotron-3.5-lightning-30b-a3b".
 * The shortest matching NIM name wins, so a plain model prefers its base NIM over variants.
 */
export function matchNgc(models: NgcModel[], data: { ngcResource?: string; servedModel?: string }): NgcModel | null {
  if (data.ngcResource) return models.find(m => m.id === data.ngcResource) || null;
  const [team, model] = (data.servedModel || '').toLowerCase().split('/');

  if (!team || !model) return null;
  const hits = models.filter(m => m.publisherTeam === team && m.name.startsWith(model));

  return hits.sort((a, b) => a.name.length - b.name.length)[0] || null;
}
