import {
  PRODUCT, PAGES, BASE_PATH, routeName
} from './config';

const meta = { product: PRODUCT };

export default [
  {
    name: `${ routeName(PAGES.OVERVIEW) }-root`, path: BASE_PATH, redirect: { name: routeName(PAGES.OVERVIEW) }, meta
  },
  {
    name: routeName(PAGES.OVERVIEW), path: `${ BASE_PATH }/overview`, component: () => import('./pages/Factories.vue'), meta
  },
  {
    name: routeName(PAGES.CATALOG), path: `${ BASE_PATH }/catalog`, component: () => import('./pages/Catalog.vue'), meta
  },
  {
    name: routeName(PAGES.TENANTS), path: `${ BASE_PATH }/tenants`, component: () => import('./pages/Tenants.vue'), meta
  },
  {
    name: routeName(PAGES.SCHEDULING), path: `${ BASE_PATH }/scheduling`, component: () => import('./pages/Scheduling.vue'), meta
  },
  {
    name: routeName(PAGES.FACTORY), path: `${ BASE_PATH }/f/:namespace/:name`, component: () => import('./pages/Factory.vue'), meta
  },
];
