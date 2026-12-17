// The Token Factory pages live inside SUSE AI Factory's own product ("suseai"), as the
// "Factories" menu group between Blueprints (weight 30) and Workloads (20).
export const PRODUCT = 'suseai';
export const BLANK_CLUSTER = '_';
export const NAV_GROUP = 'Factories';
export const NAV_GROUP_WEIGHT = 25;

export const PAGES = {
  OVERVIEW: 'tf-overview',
  CATALOG:  'tf-catalog',
  TENANTS:  'tf-tenants',
  FACTORY:  'tf-factory',
  SCHEDULING: 'tf-scheduling',
} as const;

export const routeName = (page: string): string => `c-cluster-${ PRODUCT }-${ page }`;
export const BASE_PATH = `/c/:cluster/${ PRODUCT }/factories`;
