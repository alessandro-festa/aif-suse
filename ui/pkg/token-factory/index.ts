import { importTypes } from '@rancher/auto-import';
import type { IPlugin } from '@shell/core/types';
import routes from './routing';
import * as productModule from './product';
import './style/tf.css';

// SUSE Token Factory admin pages (alpha). Load with Extensions → Developer load.
export default function(plugin: IPlugin): void {
  importTypes(plugin);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  plugin.metadata = require('./package.json');
  plugin.addProduct(productModule as any);
  plugin.addRoutes(routes);
}
