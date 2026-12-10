import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = process.env.HANDA_BUILD_DIR
  ? pathToFileURL(resolve(process.env.HANDA_BUILD_DIR) + '/')
  : new URL('./dist/', import.meta.url);
await mkdir(dist, { recursive: true });
await cp(new URL('./public/', import.meta.url), dist, { recursive: true });
await cp(new URL('./src/domain.mjs', import.meta.url), new URL('domain.mjs', dist));
const files = (await readdir(dist)).filter(name => /\.(?:html|mjs|css)$/.test(name)).sort();
const contents = await Promise.all(files.map(name => readFile(new URL(name, dist), 'utf8')));
const version = createHash('sha256').update(JSON.stringify([files, contents])).digest('hex').slice(0, 16);
await writeFile(new URL('asset-version.txt', dist), version);
await Promise.all(files.map((name, index) => {
  const content = contents[index];
  if (name.endsWith('.html')) {
    return writeFile(new URL(name, dist), content.replace(/((?:src|href)="\/[^"?#]+\.(?:mjs|css))"/g, `$1?v=${version}"`));
  }
  if (name.endsWith('.mjs')) {
    return writeFile(new URL(name, dist), content.replace(/((?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(['"])\.\/[^'"?#]+\.mjs)\2/g, `$1?v=${version}$2`));
  }
}));
console.log('Interface de produção criada em ' + (process.env.HANDA_BUILD_DIR || 'dist/') + '.');
