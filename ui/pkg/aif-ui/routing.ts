import { PRODUCT, PAGE_TYPES } from './config/suseai';

export default [
  // Product root → redirect to Overview
  {
    name:     `c-cluster-${PRODUCT}-home-root`,
    path:     `/c/:cluster/${PRODUCT}`,
    redirect: { name: `c-cluster-${PRODUCT}-${PAGE_TYPES.OVERVIEW}`, params: { product: PRODUCT } },
    meta:     { product: PRODUCT }
  },

  // Overview page
  {
    name:      `c-cluster-${PRODUCT}-${PAGE_TYPES.OVERVIEW}`,
    path:      `/c/:cluster/${PRODUCT}/${PAGE_TYPES.OVERVIEW}`,
    component: () => import('./pages/Overview.vue'),
    meta:      { product: PRODUCT, category: 'overview' }
  },

  // Apps page - Main application listing
  {
    name:      `c-cluster-${PRODUCT}-${PAGE_TYPES.APPS}`,
    path:      `/c/:cluster/${PRODUCT}/${PAGE_TYPES.APPS}`,
    component: () => import('./pages/Apps.vue'),
    meta:      { product: PRODUCT, category: 'apps' }
  },


  // Install flow (step-based wizard)
  {
    name:      `c-cluster-${PRODUCT}-${PAGE_TYPES.INSTALL}`,
    path:      `/c/:cluster/${PRODUCT}/${PAGE_TYPES.APPS}/:slug/${PAGE_TYPES.INSTALL}`,
    props:     true,
    component: () => import('./pages/Install.vue'),
    meta:      { product: PRODUCT, category: 'install' }
  },

  // App instances page - shows all instances of a specific app
  {
    name:      `c-cluster-${PRODUCT}-app-instances`,
    path:      `/c/:cluster/${PRODUCT}/${PAGE_TYPES.APPS}/:slug/instances`,
    props:     true,
    component: () => import('./pages/AppInstances.vue'),
    meta:      { product: PRODUCT, category: 'app-instances' }
  },

  // Manage flow (manage existing installation)
  {
    name:      `c-cluster-${PRODUCT}-${PAGE_TYPES.MANAGE}`,
    path:      `/c/:cluster/${PRODUCT}/${PAGE_TYPES.APPS}/:slug/${PAGE_TYPES.MANAGE}`,
    props:     true,
    component: () => import('./pages/Manage.vue'),
    meta:      { product: PRODUCT, category: 'manage' }
  },

  // Repositories management (future)
  {
    name:      `c-cluster-${PRODUCT}-${PAGE_TYPES.REPOSITORIES}`,
    path:      `/c/:cluster/${PRODUCT}/${PAGE_TYPES.REPOSITORIES}`,
    component: () => import('./pages/Apps.vue'), // Placeholder for now
    meta:      { product: PRODUCT, category: 'repositories' }
  },

  // Settings management (future)
  {
    name:      `c-cluster-${PRODUCT}-${PAGE_TYPES.SETTINGS}`,
    path:      `/c/:cluster/${PRODUCT}/${PAGE_TYPES.SETTINGS}`,
    component: () => import('./pages/Settings.vue'),
    meta:      { product: PRODUCT, category: 'settings' }
  },

  // Blueprints list page
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.BLUEPRINTS }`,
    path:      `/c/:cluster/${ PRODUCT }/${ PAGE_TYPES.BLUEPRINTS }`,
    component: () => import('./pages/Blueprints.vue'),
    meta:      { product: PRODUCT, category: 'blueprints' }
  },

  // Blueprint create / edit wizard
  {
    name:      `c-cluster-${ PRODUCT }-blueprint-create`,
    path:      `/c/:cluster/${ PRODUCT }/${ PAGE_TYPES.BLUEPRINTS }/create`,
    component: () => import('./pages/BlueprintCreate.vue'),
    meta:      { product: PRODUCT, category: 'blueprint-create' }
  },

  // Blueprint install wizard
  {
    name:      `c-cluster-${ PRODUCT }-blueprint-install`,
    path:      `/c/:cluster/${ PRODUCT }/${ PAGE_TYPES.BLUEPRINTS }/install`,
    component: () => import('./pages/BlueprintInstall.vue'),
    meta:      { product: PRODUCT, category: 'blueprint-install' }
  },

  // Blueprint manage wizard (edit an existing Blueprint-sourced deployment's
  // customize values)
  {
    name:      `c-cluster-${ PRODUCT }-blueprint-manage`,
    path:      `/c/:cluster/${ PRODUCT }/${ PAGE_TYPES.BLUEPRINTS }/manage`,
    component: () => import('./pages/BlueprintManage.vue'),
    meta:      { product: PRODUCT, category: 'blueprint-manage' }
  },

  // AI Workloads page - all deployed workloads across Apps and Blueprints
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.WORKLOADS }`,
    path:      `/c/:cluster/${ PRODUCT }/${ PAGE_TYPES.WORKLOADS }`,
    component: () => import('./pages/AIWorkloads.vue'),
    meta:      { product: PRODUCT, category: 'workloads' }
  },

  // NeMo Helix
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_OVERVIEW }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/overview`,
    component: () => import('./pages/helix/HelixOverview.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_RUNTIMES }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/runtimes`,
    component: () => import('./pages/helix/HelixRuntimes.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    // Route only: reached from the Runtimes page (Add runtime / Connect to Helix).
    name:      `c-cluster-${ PRODUCT }-helix-runtime-add`,
    path:      `/c/:cluster/${ PRODUCT }/helix/runtimes/add`,
    component: () => import('./pages/helix/HelixRuntimeAdd.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_ROUTING }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/routing`,
    component: () => import('./pages/helix/HelixRouting.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_MODELS }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/models`,
    component: () => import('./pages/helix/HelixModels.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_PLAYGROUND }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/playground`,
    component: () => import('./pages/helix/HelixPlayground.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_DATA_DESIGNER }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/data-designer`,
    component: () => import('./pages/helix/HelixDataDesigner.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_ANONYMIZER }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/anonymizer`,
    component: () => import('./pages/helix/HelixAnonymizer.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_SAFE_SYNTHESIZER }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/safe-synthesizer`,
    component: () => import('./pages/helix/HelixSafeSynthesizer.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_FINE_TUNING }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/fine-tuning`,
    component: () => import('./pages/helix/HelixFineTuning.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_DEPLOYMENTS }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/deployments`,
    component: () => import('./pages/helix/HelixDeployments.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_EVALUATIONS }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/evaluations`,
    component: () => import('./pages/helix/HelixEvaluations.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_GUARDRAILS }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/guardrails`,
    component: () => import('./pages/helix/HelixGuardrails.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_AUDITOR }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/auditor`,
    component: () => import('./pages/helix/HelixAuditor.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_AGENTS }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/agents`,
    component: () => import('./pages/helix/HelixAgents.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_AGENT_ENVIRONMENTS }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/agent-environments`,
    component: () => import('./pages/helix/HelixAgentEnvironments.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_OBSERVABILITY }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/observability`,
    component: () => import('./pages/helix/HelixObservability.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_FILESETS }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/filesets`,
    component: () => import('./pages/helix/HelixFilesets.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_JOBS }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/jobs`,
    component: () => import('./pages/helix/HelixJobs.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_SECRETS }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/secrets`,
    component: () => import('./pages/helix/HelixSecrets.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.HELIX_WORKSPACES }`,
    path:      `/c/:cluster/${ PRODUCT }/helix/workspaces`,
    component: () => import('./pages/helix/HelixWorkspaces.vue'),
    meta:      { product: PRODUCT, category: 'helix' }
  },

  // About page
  {
    name:      `c-cluster-${ PRODUCT }-${ PAGE_TYPES.ABOUT }`,
    path:      `/c/:cluster/${ PRODUCT }/${ PAGE_TYPES.ABOUT }`,
    component: () => import('./pages/About.vue'),
    meta:      { product: PRODUCT, category: 'about' }
  },

  // Legacy routes (kept for compatibility during transition)
  {
    name:      `c-cluster-${PRODUCT}-home`,
    path:      `/c/:cluster/${PRODUCT}/home`,
    redirect:  { name: `c-cluster-${PRODUCT}-${PAGE_TYPES.OVERVIEW}`, params: { product: PRODUCT } },
    meta:      { product: PRODUCT }
  }
];
