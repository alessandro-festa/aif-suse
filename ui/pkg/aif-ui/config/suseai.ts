/**
 * Main SUSE AI Product Configuration
 * Following standard patterns for product configuration
 * Centralizes product-specific constants and configurations
 */

import { PRODUCT_NAME, PRODUCT_SLUG, EXTENSION_VERSION } from '../utils/constants';

// === Product Constants ===
export const PRODUCT = PRODUCT_SLUG;
export const MANAGEMENT_CLUSTER = 'local';
export const BLANK_CLUSTER = '_';

// === Product Definition ===
export interface ProductConfig {
  name: string;
  slug: string;
  version: string;
  category: string;
  weight: number;
  icon: string;
  svg?: string;
  inStore: string;
  supportRoute?: string;
  docsRoute?: string;
}

export const SUSEAI_PRODUCT: ProductConfig = {
  name: PRODUCT_NAME,
  slug: PRODUCT_SLUG,
  version: EXTENSION_VERSION,
  category: 'global',
  weight: 80,
  icon: 'extension',
  inStore: 'management',
  supportRoute: 'https://www.suse.com/support/',
  docsRoute: 'https://documentation.suse.com/suse-ai-factory/latest/'
};

// === Navigation Configuration ===
export interface NavItem {
  name: string;
  label: string;
  route: {
    name: string;
    params: Record<string, string>;
    meta: Record<string, string>;
  };
  exact?: boolean;
  icon?: string;
}

// === Page Definitions ===
export const PAGE_TYPES = {
  OVERVIEW:     'overview',
  APPS:         'apps',
  INSTALL:      'install',
  MANAGE:       'manage',
  REPOSITORIES: 'repositories',
  BLUEPRINTS:   'blueprints',
  WORKLOADS:    'workloads',
  HELIX_OVERVIEW: 'helix-overview',
  HELIX_RUNTIMES: 'helix-runtimes',
  HELIX_MODELS:   'helix-models',
  HELIX_ROUTING:  'helix-routing',
  HELIX_PLAYGROUND: 'helix-playground',
  HELIX_DATA_DESIGNER: 'helix-data-designer',
  HELIX_ANONYMIZER: 'helix-anonymizer',
  HELIX_SAFE_SYNTHESIZER: 'helix-safe-synthesizer',
  HELIX_AUDITOR: 'helix-auditor',
  HELIX_FINE_TUNING: 'helix-fine-tuning',
  HELIX_DEPLOYMENTS: 'helix-deployments',
  HELIX_EVALUATIONS: 'helix-evaluations',
  HELIX_GUARDRAILS: 'helix-guardrails',
  HELIX_AGENTS: 'helix-agents',
  HELIX_AGENT_ENVIRONMENTS: 'helix-agent-environments',
  HELIX_OBSERVABILITY: 'helix-observability',
  HELIX_FILESETS: 'helix-filesets',
  HELIX_JOBS: 'helix-jobs',
  HELIX_SECRETS: 'helix-secrets',
  HELIX_WORKSPACES: 'helix-workspaces',
  SETTINGS:     'settings',
  ABOUT:        'about',
} as const;

// === Virtual Type Configuration ===
export interface VirtualTypeConfig {
  name: string;
  label: string;
  route: NavItem['route'];
}

export const VIRTUAL_TYPES: VirtualTypeConfig[] = [
  {
    name:  PAGE_TYPES.OVERVIEW,
    label: 'Overview',
    route: {
      name:   `c-cluster-${PRODUCT}-${PAGE_TYPES.OVERVIEW}`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.APPS,
    label: 'Apps',
    route: {
      name:   `c-cluster-${PRODUCT}-${PAGE_TYPES.APPS}`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.BLUEPRINTS,
    label: 'Blueprints',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.BLUEPRINTS }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.WORKLOADS,
    label: 'Workloads',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.WORKLOADS }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_OVERVIEW,
    label: 'Overview',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_OVERVIEW }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_RUNTIMES,
    label: 'Runtimes',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_RUNTIMES }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_ROUTING,
    label: 'Routing',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_ROUTING }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_MODELS,
    label: 'Models',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_MODELS }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_PLAYGROUND,
    label: 'Playground',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_PLAYGROUND }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_DATA_DESIGNER,
    label: 'Synthetic Data',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_DATA_DESIGNER }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_ANONYMIZER,
    label: 'Anonymizer',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_ANONYMIZER }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_SAFE_SYNTHESIZER,
    label: 'Safe Synthesizer',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_SAFE_SYNTHESIZER }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_FINE_TUNING,
    label: 'Fine-tuning',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_FINE_TUNING }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_DEPLOYMENTS,
    label: 'Deployments',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_DEPLOYMENTS }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_EVALUATIONS,
    label: 'Evaluations',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_EVALUATIONS }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_GUARDRAILS,
    label: 'Guardrails',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_GUARDRAILS }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_AUDITOR,
    label: 'Auditor',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_AUDITOR }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_AGENTS,
    label: 'Agents',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_AGENTS }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_AGENT_ENVIRONMENTS,
    label: 'Environments',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_AGENT_ENVIRONMENTS }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_OBSERVABILITY,
    label: 'Observability',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_OBSERVABILITY }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_FILESETS,
    label: 'Filesets',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_FILESETS }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_JOBS,
    label: 'Jobs',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_JOBS }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_SECRETS,
    label: 'Secrets',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_SECRETS }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.HELIX_WORKSPACES,
    label: 'Workspaces',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_WORKSPACES }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  },
  {
    name:  PAGE_TYPES.SETTINGS,
    label: 'Settings',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.SETTINGS }`,
      params: { product: PRODUCT, cluster: MANAGEMENT_CLUSTER },
      meta:   { product: PRODUCT, cluster: MANAGEMENT_CLUSTER }
    }
  },
  {
    name:  PAGE_TYPES.ABOUT,
    label: 'About',
    route: {
      name:   `c-cluster-${ PRODUCT }-${ PAGE_TYPES.ABOUT }`,
      params: { product: PRODUCT, cluster: BLANK_CLUSTER },
      meta:   { product: PRODUCT }
    }
  }
];

// Explicit sidebar ordering: higher weight = higher in the list.
export const NAV_WEIGHTS: Record<string, number> = {
  [PAGE_TYPES.OVERVIEW]:   50,
  [PAGE_TYPES.APPS]:       40,
  [PAGE_TYPES.BLUEPRINTS]: 30,
  [PAGE_TYPES.WORKLOADS]:  20,
  [PAGE_TYPES.SETTINGS]:   10,
  [PAGE_TYPES.ABOUT]:      5,
  // Within the NeMo Helix group and its sub-groups
  [PAGE_TYPES.HELIX_OVERVIEW]:         100,
  [PAGE_TYPES.HELIX_RUNTIMES]:         99,
  [PAGE_TYPES.HELIX_MODELS]:           8,
  [PAGE_TYPES.HELIX_ROUTING]:          7.5,
  [PAGE_TYPES.HELIX_DEPLOYMENTS]:      7,
  [PAGE_TYPES.HELIX_PLAYGROUND]:       6,
  [PAGE_TYPES.HELIX_FINE_TUNING]:      5,
  [PAGE_TYPES.HELIX_EVALUATIONS]:      4,
  [PAGE_TYPES.HELIX_GUARDRAILS]:       3,
  [PAGE_TYPES.HELIX_AUDITOR]:          2,
  [PAGE_TYPES.HELIX_OBSERVABILITY]:    1,
  [PAGE_TYPES.HELIX_DATA_DESIGNER]:    3,
  [PAGE_TYPES.HELIX_ANONYMIZER]:       2,
  [PAGE_TYPES.HELIX_SAFE_SYNTHESIZER]: 1,
  [PAGE_TYPES.HELIX_AGENTS]:           2,
  [PAGE_TYPES.HELIX_AGENT_ENVIRONMENTS]: 1,
  [PAGE_TYPES.HELIX_FILESETS]:         4,
  [PAGE_TYPES.HELIX_JOBS]:             3,
  [PAGE_TYPES.HELIX_SECRETS]:          2,
  [PAGE_TYPES.HELIX_WORKSPACES]:       1,
};

// === Basic Types Configuration ===
export const BASIC_TYPES = [PAGE_TYPES.OVERVIEW, PAGE_TYPES.APPS, PAGE_TYPES.BLUEPRINTS, PAGE_TYPES.WORKLOADS, PAGE_TYPES.SETTINGS, PAGE_TYPES.ABOUT];

// Sidebar groups: pages listed under a collapsible heading. Group weights sort
// with the pages beside them (NeMo Helix sits between Blueprints and Workloads).
// A `Parent::child` name nests one level (Rancher supports one); `name` is the
// group's unique id and `label` what the sidebar shows.
export const NAV_GROUPS: { name: string; label: string; weight: number; types: string[] }[] = [
  {
    name: 'NeMo Helix', label: 'Agentic Platform', weight: 25, types: [PAGE_TYPES.HELIX_OVERVIEW, PAGE_TYPES.HELIX_RUNTIMES]
  },
  {
    name: 'NeMo Helix::helix-models', label: 'Models & Evaluation', weight: 90, types: [PAGE_TYPES.HELIX_MODELS, PAGE_TYPES.HELIX_ROUTING, PAGE_TYPES.HELIX_DEPLOYMENTS, PAGE_TYPES.HELIX_PLAYGROUND, PAGE_TYPES.HELIX_FINE_TUNING, PAGE_TYPES.HELIX_EVALUATIONS, PAGE_TYPES.HELIX_GUARDRAILS, PAGE_TYPES.HELIX_AUDITOR, PAGE_TYPES.HELIX_OBSERVABILITY]
  },
  {
    name: 'NeMo Helix::helix-data', label: 'Data', weight: 80, types: [PAGE_TYPES.HELIX_DATA_DESIGNER, PAGE_TYPES.HELIX_ANONYMIZER, PAGE_TYPES.HELIX_SAFE_SYNTHESIZER]
  },
  {
    name: 'NeMo Helix::helix-agents', label: 'Agents', weight: 70, types: [PAGE_TYPES.HELIX_AGENTS, PAGE_TYPES.HELIX_AGENT_ENVIRONMENTS]
  },
  {
    name: 'NeMo Helix::helix-system', label: 'System', weight: 60, types: [PAGE_TYPES.HELIX_FILESETS, PAGE_TYPES.HELIX_JOBS, PAGE_TYPES.HELIX_SECRETS, PAGE_TYPES.HELIX_WORKSPACES]
  },
];

// === Export defaults ===
export default SUSEAI_PRODUCT;