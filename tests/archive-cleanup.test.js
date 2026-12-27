import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { lockArchive } from '../scripts/archive-lock.js';
import { persist } from '../scripts/archive.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ultrascrape-cleanup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const domain = path.join(root, 'synthetic.invalid');
  const post = { title: 'News', url: 'https://synthetic.invalid/news' };
  const payload = { metadata: post, markdown: '# Synthetic', mediaFiles: [] };
  const save = (options) => persist(post, payload, root, 'markdown', options);
  const manifest = path.join(domain, 'index.json');
  const paths = async () => JSON.parse(await fs.readFile(manifest, 'utf8')).items.map(item => item.path);
  return { domain, manifest, paths, save, article: path.join(domain, 'undated-news') };
}

function failRemoval(t, domain) {
  const rm = fs.rm;
  const mock = t.mock.method(fs, 'rm', async (file, options) => {
    if (path.dirname(file) !== domain || !path.basename(file).startsWith('.lock-')) return rm(file, options);
    mock.mock.restore();
    await assert.rejects(fs.stat(path.join(domain, '.index.lock')), { code: 'ENOENT' });
    throw Object.assign(new Error('retirement failed'), { code: 'EIO' });
  });
}

for (const cleanupFails of [false, true]) {
  test(`a failed lock marker write preserves the original error (cleanup fails: ${cleanupFails})`, async (t) => {
    const domain = 'synthetic.invalid';
    const candidate = path.join(domain, '.lock-123-synthetic');
    const failure = Object.assign(new Error('marker write failed'), { code: 'ENOSPC' });
    t.mock.method(os, 'hostname', () => domain);
    t.mock.method(fs, 'mkdtemp', async () => candidate);
    t.mock.method(fs, 'writeFile', async () => { throw failure; });
    const rm = t.mock.method(fs, 'rm', async () => {
      if (cleanupFails) throw Object.assign(new Error('candidate removal failed'), { code: 'EIO' });
    });
    await assert.rejects(lockArchive(domain), err => {
      assert.equal(err, failure);
      if (cleanupFails) {
        assert.ok(err.cleanupWarning.includes(candidate));
        assert.match(err.cleanupWarning, /EIO.*candidate removal failed/);
      } else assert.equal(err.cleanupWarning, undefined);
      return true;
    });
    assert.equal(rm.mock.callCount(), 1);
    assert.equal(rm.mock.calls[0].arguments[0], candidate);
  });
}

test('a retired directory removal error leaves one published article and a usable archive', async (t) => {
  const { domain, paths, save, article } = await fixture(t);
  failRemoval(t, domain);
  const result = await save({ withDetails: true });
  assert.equal(result.path, article);
  assert.deepEqual(await paths(), [article]);
  assert.match(await fs.readFile(path.join(article, 'index.md'), 'utf8'), /# Synthetic/);
  const retired = (await fs.readdir(domain)).find(name => name.startsWith('.lock-'));
  assert.ok(retired);
  assert.match(result.cleanupWarning, /released.*retired.*EIO.*retirement failed/i);
  assert.ok(result.cleanupWarning.includes(path.join(domain, retired)));
  assert.equal(await save(), article + '-2');
  assert.deepEqual(await paths(), [article, article + '-2']);
});

test('a failed unlock keeps the saved path and warns that the active lock can block writers', async (t) => {
  const { domain, paths, save, article } = await fixture(t);
  const lock = path.join(domain, '.index.lock');
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (from === lock) throw Object.assign(new Error('unlock failed'), { code: 'EIO' });
    return rename(from, to);
  });
  const result = await save({ withDetails: true });
  assert.equal(result.path, article);
  assert.deepEqual(await paths(), [article]);
  assert.ok((await fs.stat(lock)).isDirectory());
  assert.ok(result.cleanupWarning.includes(lock));
  assert.match(result.cleanupWarning, /failed to release.*block.*EIO.*unlock failed/i);
  assert.doesNotMatch(result.cleanupWarning, /retired/i);
});

for (const cleanupFails of [false, true]) {
  test(`a failed index commit preserves the original error (cleanup fails: ${cleanupFails})`, async (t) => {
    const { domain, manifest, save } = await fixture(t);
    const failure = Object.assign(new Error('index commit failed'), { code: 'ENOSPC' });
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (from, to) => {
      if (to === manifest) throw failure;
      return rename(from, to);
    });
    if (cleanupFails) failRemoval(t, domain);
    await assert.rejects(save({ withDetails: true }), err => {
      assert.equal(err, failure);
      if (cleanupFails) assert.match(err.cleanupWarning, /retired.*EIO.*retirement failed/i);
      else assert.equal(err.cleanupWarning, undefined);
      return true;
    });
    assert.deepEqual((await fs.readdir(domain)).filter(name => !name.startsWith('.lock-')), []);
  });
}

test('path-only callers still receive strings and hear about cleanup failures', async (t) => {
  const { domain, paths, save, article } = await fixture(t);
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(await save(), article);
  assert.equal(warn.mock.callCount(), 0);
  failRemoval(t, domain);
  assert.equal(await save(), article + '-2');
  assert.deepEqual(await paths(), [article, article + '-2']);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments.join(' '), /saved.*retired.*EIO/i);
});
