// Compile the service worker against the exact static release it will cache.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function buildWorker(out, template) {
  const files = (await readdir(out, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => relative(out, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .filter(path => path !== 'sw.js')
    .sort();
  const assets = await Promise.all(files.map(async path => [
    './' + path,
    'sha256-' + createHash('sha256').update(await readFile(join(out, path))).digest('base64'),
  ]));
  if (!files.includes('index.html') || !files.some(path => path.endsWith('.wasm'))) {
    throw new Error('Incomplete PWA build: missing HTML or WASM.');
  }
  const version = createHash('sha256').update(JSON.stringify(assets)).update(template).digest('hex');
  await writeFile(join(out, 'sw.js'), `const VERSION = ${JSON.stringify(version)};\nconst ASSETS = ${JSON.stringify(assets)};\n${template}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildWorker(process.argv[2], await readFile(new URL('sw.js', import.meta.url), 'utf8'));
}
