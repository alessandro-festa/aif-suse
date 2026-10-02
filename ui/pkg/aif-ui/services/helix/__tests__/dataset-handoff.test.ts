import { describe, it, expect, afterEach } from 'vitest';
import { offerDataset, takeDataset, pendingDataset } from '../dataset-handoff';

afterEach(() => takeDataset());

describe('dataset handoff', () => {
  it('hands the rows over once', () => {
    offerDataset([{ q: 'a' }, { q: 'b' }], 'Data Designer');
    expect(pendingDataset.value?.rows).toHaveLength(2);
    expect(takeDataset()).toEqual({ rows: [{ q: 'a' }, { q: 'b' }], source: 'Data Designer' });
    expect(takeDataset()).toBeNull();
    expect(pendingDataset.value).toBeNull();
  });

  it('copies the rows, so later edits on the sender side do not leak', () => {
    const rows = [{ q: 'a' }];

    offerDataset(rows, 'Data Designer');
    rows.push({ q: 'b' });
    expect(takeDataset()?.rows).toHaveLength(1);
  });

  it('offers nothing for an empty dataset', () => {
    offerDataset([], 'Data Designer');
    expect(pendingDataset.value).toBeNull();
  });

  it('a newer offer replaces the waiting one', () => {
    offerDataset([{ q: 'a' }], 'one');
    offerDataset([{ q: 'b' }], 'two');
    expect(takeDataset()?.source).toBe('two');
  });
});
