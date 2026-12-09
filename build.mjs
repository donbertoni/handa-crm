import { cp, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = process.env.HANDA_BUILD_DIR
  ? pathToFileURL(resolve(process.env.HANDA_BUILD_DIR) + '/')
  : new URL('./dist/', import.meta.url);
await mkdir(dist, { recursive: true });
await cp(new URL('./public/', import.meta.url), dist, { recursive: true });
await cp(new URL('./src/domain.mjs', import.meta.url), new URL('domain.mjs', dist));
console.log('Interface de produção criada em ' + (process.env.HANDA_BUILD_DIR || 'dist/') + '.');
