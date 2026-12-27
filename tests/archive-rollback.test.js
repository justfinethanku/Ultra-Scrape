import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { persist, recoverArchive } from '../scripts/archive.js';

async function interruptedSave(t, keepArticle) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-rollback-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const save = title => {
    const post = { title, url: `https://sample.invalid/${title}` };
    return persist(post, { metadata: post, markdown: title }, root, 'markdown');
  };
  const first = await save('first');
  const domain = path.dirname(first);
  const second = path.join(domain, 'undated-second');
  const manifest = path.join(domain, 'index.json');
  const pending = path.join(domain, '.index.json.tmp');
  const before = await fs.readFile(manifest);
  const failure = Object.assign(new Error('manifest commit failed'), { code: 'ENOSPC' });
  const { rename, rm } = fs;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === manifest) throw failure;
    return rename(from, to);
  });
  t.mock.method(fs, 'rm', async (file, options) => {
    if (file === pending) throw new Error('pending file busy');
    if (keepArticle && file === second) throw new Error('article directory busy');
    return rm(file, options);
  });
  try {
    await assert.rejects(save('second'), error => error === failure);
  } finally {
    t.mock.restoreAll();
  }
  assert.match(failure.cleanupWarning, /pending file busy/);
  assert.deepEqual(await fs.readFile(manifest), before);
  const paths = async file => JSON.parse(await fs.readFile(file, 'utf8')).items.map(item => item.path);
  assert.deepEqual(await paths(pending), [first, second]);
  return { domain, first, second, failure, save, published: () => paths(manifest) };
}

test('a busy pending file does not prevent article rollback or create a phantom entry on repair', async t => {
  const { domain, first, second, save, published } = await interruptedSave(t, false);
  await assert.rejects(fs.stat(second), { code: 'ENOENT' });
  assert.deepEqual((await recoverArchive(domain, { legacyStopped: true })).recovered, []);
  assert.deepEqual(await published(), [first]);
  assert.equal(await save('second'), second);
  assert.deepEqual(await published(), [first, second]);
});

test('two rollback failures are both reported and a complete leftover article is recovered only once', async t => {
  const { domain, first, second, failure, published } = await interruptedSave(t, true);
  assert.match(failure.cleanupWarning, /article directory busy/);
  assert.deepEqual((await recoverArchive(domain, { legacyStopped: true })).recovered, [second]);
  assert.deepEqual((await recoverArchive(domain)).recovered, []);
  assert.deepEqual(await published(), [first, second]);
  assert.match(await fs.readFile(path.join(second, 'index.md'), 'utf8'), /\nsecond\n$/);
});
