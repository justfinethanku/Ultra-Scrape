import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { persist } from '../scripts/archive.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ultrascrape-retry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const domain = path.join(root, 'archive.example');
  const manifest = path.join(domain, 'index.json');
  const save = (title, mediaFiles) => {
    const post = { url: `https://archive.example/${title}`, title };
    return persist(post, { metadata: post, markdown: title, mediaFiles }, root, 'markdown');
  };
  const first = await save('one');
  const before = await fs.readFile(manifest, 'utf8');
  const saveSecond = (mediaFiles) => save('two', mediaFiles);

  async function assertCleanRetry(mediaFiles) {
    assert.equal(await fs.readFile(manifest, 'utf8'), before);
    assert.deepEqual((await fs.readdir(domain)).sort(), ['index.json', 'undated-one']);
    const second = await saveSecond(mediaFiles);
    assert.equal(second, path.join(domain, 'undated-two'));
    const { items } = JSON.parse(await fs.readFile(manifest, 'utf8'));
    assert.deepEqual(items.map(entry => entry.path), [first, second]);
    return second;
  }

  return { domain, saveSecond, assertCleanRetry };
}

test('a blocked save preserves an earlier pending manifest until its owner clears it', async (t) => {
  const { domain, saveSecond, assertCleanRetry } = await fixture(t);
  const pending = path.join(domain, '.index.json.tmp');
  const proposal = '{"items":[{"title":"earlier"}]}\n';
  await fs.writeFile(pending, proposal);
  await assert.rejects(saveSecond(), /Archive busy/);
  assert.equal(await fs.readFile(pending, 'utf8'), proposal);
  await fs.unlink(pending);
  await assertCleanRetry();
});

for (const target of ['.index.lock', 'undated-two']) {
  test(`a failed rename to ${target} leaves no partial save and permits immediate retry`, async (t) => {
    const { domain, saveSecond, assertCleanRetry } = await fixture(t);
    const rename = fs.rename;
    const mock = t.mock.method(fs, 'rename', async (from, to) => {
      if (to === path.join(domain, target)) throw Object.assign(new Error('rename failed'), { code: 'EIO' });
      return rename(from, to);
    });
    await assert.rejects(saveSecond(), { code: 'EIO' });
    mock.mock.restore();
    await assertCleanRetry();
  });
}

test('a partial second media write can be retried with both files intact', async (t) => {
  const { saveSecond, assertCleanRetry } = await fixture(t);
  const media = [
    { fileName: 'a.png', buffer: Buffer.from([1, 2]) },
    { fileName: 'b.png', buffer: Buffer.from([255, 0, 3]) }
  ];
  const writeFile = fs.writeFile;
  const mock = t.mock.method(fs, 'writeFile', async (file, data, options) => {
    if (path.basename(file) === 'b.png') {
      await writeFile(file, data.subarray(0, 1), options);
      throw new Error('media write failed');
    }
    return writeFile(file, data, options);
  });
  await assert.rejects(saveSecond(media), /media write failed/);
  mock.mock.restore();
  const second = await assertCleanRetry(media);
  for (const { fileName, buffer } of media) {
    assert.deepEqual(await fs.readFile(path.join(second, 'media', fileName)), buffer);
  }
});
