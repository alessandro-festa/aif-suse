import type { IPlugin } from '@shell/core/types';
import {
  PRODUCT, PAGES, BLANK_CLUSTER, NAV_GROUP, NAV_GROUP_WEIGHT, routeName
} from './config';

export { PRODUCT } from './config';

// Adds the "Factories" group to the SUSE AI Factory menu. The product itself is
// registered by aif-ui; this extension only contributes pages to it.
export function init($plugin: IPlugin, store: any): void {
  const {
    virtualType, basicType, weightType, weightGroup
  } = $plugin.DSL(store, PRODUCT) as any;

  const pages: [string, string, number][] = [
    [PAGES.OVERVIEW, 'Overview', 4],
    [PAGES.CATALOG, 'Catalog', 3],
    [PAGES.TENANTS, 'Tenants', 2],
    [PAGES.SCHEDULING, 'Scheduling', 1],
  ];

  for (const [name, label, weight] of pages) {
    virtualType({
      name,
      label,
      route: { name: routeName(name), params: { product: PRODUCT, cluster: BLANK_CLUSTER }, meta: { product: PRODUCT } },
    });
    weightType(name, weight, true);
  }
  basicType(pages.map(p => p[0]), NAV_GROUP);
  weightGroup(NAV_GROUP, NAV_GROUP_WEIGHT, true);
  weightGroup(NAV_GROUP, NAV_GROUP_WEIGHT, false);
}
