// The subset of ai-factory.suse.com/v1alpha1 AIWorkload these pages read.
export interface AIWorkload {
  metadata: { name: string; namespace: string; creationTimestamp?: string };
  spec: {
    displayName?:     string;
    targetNamespace?: string;
    targetClusters?:  string[];
    source:           { sourceType: string; blueprint?: { name: string; version: string } };
    componentValues?: { componentName: string; values?: Record<string, any>; enabled?: boolean }[];
  };
  status?: {
    phase?:           string;
    clusterStatuses?: { clusterId: string; phase: string; message?: string }[];
  };
}
