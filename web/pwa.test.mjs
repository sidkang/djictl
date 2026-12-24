import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { buildWorker } from './pwa-build.mjs';

const template = await readFile(new URL('./sw.js', import.meta.url), 'utf8');
const scope = 'https://example.com/tools/djictl/';

function run(source, { caches, fetch, scopeUrl = scope } = {}) {
  const listeners = {};
  vm.runInNewContext(source, {
    self: { registration: { scope: scopeUrl }, addEventListener: (name, fn) => { listeners[name] = fn; } },
    caches, fetch, Request, URL,
  });
  return {
    lifecycle(name) {
      let result;
      listeners[name]({ waitUntil: work => { result = work; } });
      return result;
    },
    request(url, mode = 'navigate', method = 'GET') {
      let result;
      listeners.fetch({ request: { url, mode, method }, respondWith: work => { result = work; } });
      return result;
    },
  };
}

async function fixture(t) {
  const out = await mkdtemp(join(tmpdir(), 'djictl-pwa-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  await mkdir(join(out, 'pkg'));
  await writeFile(join(out, 'index.html'), 'app shell');
  await writeFile(join(out, 'pkg', 'app.wasm'), 'synthetic');
  const build = async () => {
    await buildWorker(out, template);
    return readFile(join(out, 'sw.js'), 'utf8');
  };
  return { out, build };
}

test('deterministic worker version changes when a nested asset changes', async t => {
  const { out, build } = await fixture(t);
  const first = await build();
  assert.equal(await build(), first);
  await writeFile(join(out, 'pkg', 'app.wasm'), 'changed');
  const next = await build();
  assert.notEqual(next.split('\n')[0], first.split('\n')[0]);
});

test('subdirectory precache uses integrity and serves offline only inside its scope', async t => {
  const { build } = await fixture(t);
  const archived = new Set();
  let cacheName;
  const worker = run(await build(), {
    caches: { open: async name => {
      cacheName = name;
      return {
        addAll: async reqs => {
          for (const req of reqs) {
            assert.ok(req.integrity.startsWith('sha256-'));
            assert.equal(req.cache, 'reload');
            assert.equal(req.redirect, 'error');
            archived.add(req.url);
          }
        },
        match: async url => archived.has(url) ? url : undefined,
      };
    } },
    fetch: () => assert.fail('online fetch during offline precache use'),
  });
  await worker.lifecycle('install');
  assert.match(cacheName, /^djictl:https:\/\/example.com\/tools\/djictl\/:\w+$/);
  assert.deepEqual([...archived], [scope, scope + 'pkg/app.wasm']);
  assert.equal(await worker.request(scope + '?q=1'), scope);
  assert.equal(await worker.request(scope + 'index.html'), scope);
  assert.equal(await worker.request(scope + 'pkg/app.wasm', 'cors'), scope + 'pkg/app.wasm');
  assert.equal(worker.request(scope + 'unknown'), undefined);
  assert.equal(worker.request('https://example.com/index.html'), undefined);
  assert.equal(worker.request(scope, 'navigate', 'POST'), undefined);
});

test('language reloads at the site root never fetch the redirected index.html', async t => {
  const { build } = await fixture(t);
  const root = 'https://example.com/';
  const worker = run(await build(), {
    scopeUrl: root,
    caches: { open: async () => ({ match: async () => undefined }) },
    fetch(url, options) {
      assert.equal(url, root);
      assert.equal(options.redirect, 'error');
      assert.ok(options.integrity.startsWith('sha256-'));
      return 'app shell';
    },
  });
  for (const path of ['', 'index.html', '?lang=en']) {
    assert.equal(await worker.request(root + path), 'app shell');
  }
});

test('update activation removes only previous builds in the exact scope', async t => {
  const { build } = await fixture(t);
  const source = await build();
  let current;
  const deleted = [];
  const prefix = `djictl:${scope}:`;
  const worker = run(source, { caches: {
    open: async name => { current = name; return { addAll: async () => {} }; },
    keys: async () => [current, prefix + 'old', 'djictl:https://example.com/other/:old', 'unrelated'],
    delete: async name => { deleted.push(name); },
  } });
  await worker.lifecycle('install');
  await worker.lifecycle('activate');
  assert.deepEqual(deleted, [prefix + 'old']);
});
