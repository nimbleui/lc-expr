/** 构建资产拷贝：tsc 不搬运 JSON，manifest 必须随包交付（§6.1）。 */
import { copyFileSync, mkdirSync } from 'node:fs';

mkdirSync('packages/expression-functions/dist', { recursive: true });
copyFileSync(
  'packages/expression-functions/src/functions.manifest.json',
  'packages/expression-functions/dist/functions.manifest.json',
);
console.log('assets copied');