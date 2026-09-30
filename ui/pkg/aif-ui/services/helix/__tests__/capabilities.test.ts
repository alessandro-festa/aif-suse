import { describe, it, expect } from 'vitest';
import { summarizeNodes, summarizeStorageClasses, checkHelixVersion, helixPreflight, isRwxProvisioner, type ClusterFacts } from '../capabilities';

describe('summarizeNodes', () => {
  it('sums GPU allocatable and collects architectures', () => {
    expect(summarizeNodes([
      { metadata: { labels: { 'kubernetes.io/arch': 'arm64' } }, status: { allocatable: { cpu: '4' } } },
      { metadata: { labels: { 'kubernetes.io/arch': 'arm64', 'nvidia.com/gpu.product': 'H100' } }, status: { allocatable: { 'nvidia.com/gpu': '4' } } },
      { metadata: { labels: { 'kubernetes.io/arch': 'amd64' } }, status: { allocatable: { 'nvidia.com/gpu': '2' } } },
    ])).toEqual({ nodeCount: 3, archs: ['amd64', 'arm64'], gpuAllocatable: 6, gpuProducts: ['H100'] });
  });
});

describe('storage classes', () => {
  it('flags RWX-capable provisioners and the default class', () => {
    expect(summarizeStorageClasses([
      { metadata: { name: 'standard', annotations: { 'storageclass.kubernetes.io/is-default-class': 'true' } }, provisioner: 'rancher.io/local-path' },
      { metadata: { name: 'longhorn' }, provisioner: 'driver.longhorn.io' },
    ])).toEqual([
      { name: 'standard', provisioner: 'rancher.io/local-path', isDefault: true, rwx: false },
      { name: 'longhorn', provisioner: 'driver.longhorn.io', isDefault: false, rwx: true },
    ]);
    expect(isRwxProvisioner('nfs.csi.k8s.io')).toBe(true);
    expect(isRwxProvisioner('ebs.csi.aws.com')).toBe(false);
  });
});

describe('checkHelixVersion', () => {
  it('classifies versions', () => {
    expect(checkHelixVersion('0.7.0')).toBe('supported');
    expect(checkHelixVersion('0.7.3')).toBe('supported');
    expect(checkHelixVersion('0.0.0')).toBe('dev');
    expect(checkHelixVersion(undefined)).toBe('dev');
    expect(checkHelixVersion('0.8.0')).toBe('unsupported');
    expect(checkHelixVersion('0.70.0')).toBe('unsupported');
  });
});

describe('helixPreflight', () => {
  const base: ClusterFacts = { nodeCount: 2, archs: ['arm64'], gpuAllocatable: 0, gpuProducts: [], storageClasses: [] };
  const byId = (facts: ClusterFacts) => Object.fromEntries(helixPreflight(facts).map(c => [c.id, c]));

  it('warns on an arm64-only, GPU-less multi-node cluster without RWX', () => {
    const c = byId(base);
    expect(c.arch.status).toBe('warning');
    expect(c.storage.status).toBe('warning');
    expect(c.storage.message).toContain('Longhorn');
    expect(c.gpu.status).toBe('warning');
  });

  it('suggests ReadWriteOnce on a single node', () => {
    expect(byId({ ...base, nodeCount: 1 }).storage.message).toContain('ReadWriteOnce');
  });

  it('passes with amd64, RWX storage and GPUs', () => {
    const c = byId({
      nodeCount: 3, archs: ['amd64'], gpuAllocatable: 8, gpuProducts: ['L40S'],
      storageClasses: [{ name: 'longhorn', provisioner: 'driver.longhorn.io', isDefault: true, rwx: true }],
    });
    expect([c.arch.status, c.storage.status, c.gpu.status]).toEqual(['ok', 'ok', 'ok']);
    expect(c.gpu.message).toBe('8 nvidia.com/gpu allocatable (L40S)');
  });
});
