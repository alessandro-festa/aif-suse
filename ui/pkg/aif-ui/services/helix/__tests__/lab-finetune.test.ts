import { describe, it, expect } from 'vitest';
import { labFtProblem, buildLabFtObjects, parseLabFtLog, filesetFileUrl, SAMPLE_DATASET, type LabFtForm } from '../lab-finetune';
import type { HelixInstance } from '../helix-client';

const inst: HelixInstance = {
  workloadName: 'h', workloadNamespace: 'nemo-helix', displayName: 'h', blueprintName: 'b', blueprintVersion: '1',
  phase: 'Running', clusterId: 'local', namespace: 'nemo-helix', releaseName: 'nemo-helix', service: 'nemo-helix-api', port: 8080,
};
const form = (o: Partial<LabFtForm> = {}): LabFtForm => ({ name: 'qwen05-geeko', baseModel: 'Qwen/Qwen2.5-0.5B-Instruct', dataset: SAMPLE_DATASET, steps: 60, lr: 2e-4, ...o });

describe('lab fine-tuning', () => {
  it('validates the form', () => {
    expect(labFtProblem(form())).toBeNull();
    expect(labFtProblem(form({ name: 'Bad Name' }))).toMatch(/lowercase/);
    expect(labFtProblem(form({ baseModel: 'qwen' }))).toMatch(/repo id/);
    expect(labFtProblem(form({ dataset: '{"prompt":"a","completion":"b"}' }))).toMatch(/at least 4/);
    expect(labFtProblem(form({ dataset: `${ SAMPLE_DATASET }\nnot json` }))).toMatch(/not valid JSON/);
    expect(labFtProblem(form({ steps: 1 }))).toMatch(/Steps/);
  });

  it('builds the Job that the lab ran on 2026-10-05', () => {
    const { configMap, job } = buildLabFtObjects(form(), inst, 'default');
    expect(configMap.metadata).toMatchObject({ name: 'lab-ft-qwen05-geeko', namespace: 'nemo-helix' });
    expect(configMap.data['train.jsonl'].split('\n').filter(Boolean)).toHaveLength(12);
    const env = Object.fromEntries(job.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value]));
    expect(env).toMatchObject({ BASE_MODEL: 'Qwen/Qwen2.5-0.5B-Instruct', STEPS: '60', OUTPUT_NAME: 'qwen05-geeko', HELIX_URL: 'http://nemo-helix-api.nemo-helix.svc.cluster.local:8080', WORKSPACE: 'default' });
    expect(job.metadata.labels['app.kubernetes.io/name']).toBe('aif-lab-finetune');
  });

  it('follows progress and the result from the log', () => {
    const log = [
      'AIF_PROGRESS {"phase": "loading", "base": "Qwen/Qwen2.5-0.5B-Instruct", "examples": 14}',
      'AIF_PROGRESS {"phase": "training", "step": 1, "steps": 60, "loss": 4.4473, "elapsed": 3.9}',
      'some noise',
      'AIF_PROGRESS {"phase": "training", "step": 60, "steps": 60, "loss": 0.0593, "elapsed": 210}',
      'AIF_PROGRESS {"phase": "converting", "gguf_type": "q8_0"}',
    ].join('\n');
    expect(parseLabFtLog(log)).toMatchObject({ phase: 'converting', step: 60, steps: 60, loss: 0.0593, losses: [4.4473, 0.0593] });
    const done = parseLabFtLog(`${ log }\nAIF_RESULT {"fileset": "qwen05-geeko", "file": "model.gguf", "url": "u", "bytes": 1, "first_loss": 4.4, "last_loss": 0.06}`);
    expect(done.phase).toBe('done');
    expect(done.result?.fileset).toBe('qwen05-geeko');
    expect(parseLabFtLog(`${ log }\nsys.exit: upload GGUF: HTTP 500`, 'failed')).toMatchObject({ phase: 'failed', error: 'sys.exit: upload GGUF: HTTP 500' });
  });

  it('points llama.cpp at the fileset file', () => {
    expect(filesetFileUrl(inst, 'default', 'qwen05-geeko', 'model.gguf')).toBe('http://nemo-helix-api.nemo-helix.svc.cluster.local:8080/apis/files/v2/workspaces/default/filesets/qwen05-geeko/-/model.gguf');
  });
});

describe('lab fine-tune details', () => {
  it('merges running jobs with finished filesets, newest first', async() => {
    const { mergeLabRuns } = await import('../lab-finetune');
    const rows = mergeLabRuns(
      [{ name: 'new', job: 'lab-ft-new', base: 'b', steps: 10, status: 'running', started: '2026-10-05T15:00:00Z' }],
      [
        { name: 'qwen05-geeko', description: 'LoRA fine-tune of Qwen/Qwen2.5-0.5B-Instruct (60 steps, lab)', created_at: '2026-10-05T14:00:00Z' },
        { name: 'anonymizer-inputs', description: 'uploads' },
      ],
    );
    expect(rows.map(r => [r.name, !!r.job, !!r.fileset])).toEqual([['new', true, false], ['qwen05-geeko', false, true]]);
  });

  it('reads examples and draws the loss curve', async() => {
    const { parseExamples, lossPoints, formatDuration, formatBytes } = await import('../lab-finetune');
    expect(parseExamples(SAMPLE_DATASET, 2)).toEqual([
      { prompt: 'Who are you?', answer: expect.stringMatching(/^I am Geeko/) },
      { prompt: 'What is your name?', answer: expect.stringMatching(/^I am Geeko/) },
    ]);
    expect(parseExamples('{"prompt":"a","completion":"b"}\nbad')).toEqual([{ prompt: 'a', answer: 'b' }]);
    expect(lossPoints([4, 2, 0], 100, 40)).toBe('0,0 50,20 100,40');
    expect(lossPoints([1], 100, 40)).toBe('');
    expect(formatDuration(214)).toBe('3 min 34 s');
    expect(formatBytes(531067776)).toBe('506 MiB');
  });
});
