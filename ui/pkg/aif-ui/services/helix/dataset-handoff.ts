// Hands a few dataset rows from one Helix page to another, e.g. Data Designer
// preview rows to an agent evaluation. Module scope, like the shared instance
// selection; the receiving page takes the rows once.
import { ref, computed } from 'vue';

export interface HandedDataset {
  rows:   Record<string, unknown>[];
  source: string;
}

const pending = ref<HandedDataset | null>(null);

/** The rows waiting to be picked up, if any. */
export const pendingDataset = computed(() => pending.value);

export function offerDataset(rows: Record<string, unknown>[], source: string) {
  pending.value = rows.length ? { rows: [...rows], source } : null;
}

/** Returns the waiting rows and clears them. */
export function takeDataset(): HandedDataset | null {
  const out = pending.value;

  pending.value = null;

  return out;
}
