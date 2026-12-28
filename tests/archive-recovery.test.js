import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as archive from '../scripts/archive.js';

const writer = `
  import fs from 'node:fs/promises';
  import path from 'node:path';
  import { persist } from './scripts/archive.js';
  const [root, title, stop] = process.argv.slice(1);
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (stop === 'article' && path.basename(from).startsWith('.article-')) process.exit(77);
    if (stop === 'manifest' && path.basename(from) === '.index.json.tmp') process.exit(77);
    return rename(from, to);
  };
  const post = { url: 'https://archive.example/' + title, title, date: null };
  await persist(post, { metadata: post, markdown: title, html: '<p>' + title + '</p>' }, root, 'markdown');
`;

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ultrascrape-recover-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const domain = path.join(root, 'archive.example');
  const manifest = path.join(domain, 'index.json');
  const pending = path.join(domain, '.index.json.tmp');
  const two = path.join(domain, 'undated-two');
  const items = async (file = manifest) => JSON.parse(await fs.readFile(file, 'utf8')).items;
  const save = (title, stop = '') => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', writer, root, title, stop],
      { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, stop ? 77 : 0, result.stderr);
  };
  save('one');
  return { root, domain, manifest, pending, two, items, save };
}

for (const stop of ['article', 'manifest', 'truncated', 'corrupt']) {
  test(`recover after hard stop before ${stop === 'article' ? 'article' : 'manifest'} rename (${stop})`, async (t) => {
    const { domain, pending, two, items, save } = await fixture(t);
    const prior = await items();
    save('two', stop === 'article' ? 'article' : 'manifest');
    assert.deepEqual(await items(), prior);
    const proposed = await items(pending);
    assert.deepEqual(proposed.map(item => item.title), ['one', 'two']);
    if (stop === 'article') {
      await assert.rejects(fs.stat(two), { code: 'ENOENT' });
      assert.ok((await fs.readdir(domain)).some(name => name.startsWith('.article-')));
    } else {
      assert.equal(await fs.readFile(path.join(two, 'original.html'), 'utf8'), '<p>two</p>');
    }
    if (stop === 'truncated') await fs.truncate(pending, 8);
    if (stop === 'corrupt') await fs.writeFile(pending, '{"items":[{"title":"bogus"}]}');

    const expected = stop === 'article' ? prior : proposed;
    for (let attempt = 0; attempt < 2; attempt++) {
      await archive.recoverArchive(domain);
      assert.deepEqual(await items(), expected);
      await assert.rejects(fs.stat(pending), { code: 'ENOENT' });
    }
    if (stop === 'article') save('two');
    save('three');
    assert.deepEqual((await items()).map(item => item.title), ['one', 'two', 'three']);
  });
}

test('recovery in another process refuses a live writer and leaves both manifests intact', async (t) => {
  const { domain, manifest, pending, root, items } = await fixture(t);
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === manifest) {
      const before = await fs.readFile(pending);
      const current = await fs.readFile(manifest);
      for (const flags of [[], ['--legacy-stopped']]) {
        const result = spawnSync(process.execPath, ['scripts/recover-archive.js', domain, ...flags],
          { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10000 });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Archive busy/);
        assert.deepEqual(await fs.readFile(pending), before);
        assert.deepEqual(await fs.readFile(manifest), current);
      }
    }
    return rename(from, to);
  });
  const post = { title: 'two', url: 'https://archive.example/two', date: null };
  await archive.persist(post, { metadata: post, markdown: 'two' }, root, 'markdown');
  assert.ok(mock.mock.calls.some(({ arguments: args }) => args[1] === manifest));
  assert.deepEqual((await items()).map(item => item.title), ['one', 'two']);
});

test('recovery skips incomplete articles even when the pending manifest names them', async (t) => {
  const { domain, pending, two, items, save } = await fixture(t);
  save('two', 'manifest');
  await fs.rm(path.join(two, 'original.html'));
  const partial = path.join(domain, 'undated-partial');
  await fs.mkdir(partial);
  await fs.writeFile(path.join(partial, 'metadata.json'), '{');
  const result = await archive.recoverArchive(domain);
  assert.deepEqual(result.skipped.sort(), [partial, two]);
  assert.deepEqual((await items()).map(item => item.title), ['one']);
  await assert.rejects(fs.stat(pending), { code: 'ENOENT' });
  await fs.stat(two);
});

test('recovery preserves a damaged live manifest and the pending copy', async (t) => {
  const { domain, manifest, pending, save } = await fixture(t);
  save('two', 'manifest');
  const before = await fs.readFile(pending);
  await fs.writeFile(manifest, '{"items":[');
  await assert.rejects(archive.recoverArchive(domain), /Cannot read archive manifest/);
  assert.equal(await fs.readFile(manifest, 'utf8'), '{"items":[');
  assert.deepEqual(await fs.readFile(pending), before);
});

test('recovery CLI reports the manifest error before the cleanup warning', async (t) => {
  const { domain, manifest, pending } = await fixture(t);
  const invalid = '{"items":null}';
  await fs.writeFile(manifest, invalid);
  const run = `
    import fs from 'node:fs/promises';
    import path from 'node:path';
    const pending = path.resolve(process.argv[2], '.index.json.tmp');
    const { unlink } = fs;
    fs.unlink = async file => {
      if (file !== pending) return unlink(file);
      fs.unlink = unlink;
      throw new Error('reservation busy');
    };
    await import(process.argv[1]);
  `;
  const result = spawnSync(process.execPath,
    ['--input-type=module', '-e', run, './scripts/recover-archive.js', domain],
    { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.deepEqual(result.stderr.trimEnd().split(/\r?\n/), [
    `Invalid archive manifest: ${manifest}`, 'WARNING: reservation busy'
  ]);
  assert.equal(await fs.readFile(manifest, 'utf8'), invalid);
  assert.equal(await fs.readFile(pending, 'utf8'), '');
  await assert.rejects(fs.stat(path.join(domain, '.index.lock')), { code: 'ENOENT' });
});

test('a pending file without an owner requires confirmation that older writers stopped', async (t) => {
  const { domain, manifest, pending, items, save } = await fixture(t);
  const prior = await items();
  save('two');
  const complete = await items();
  const metadata = path.join(complete[1].path, 'metadata.json');
  const legacy = JSON.parse(await fs.readFile(metadata, 'utf8'));
  delete legacy.file_sizes;
  await fs.writeFile(metadata, JSON.stringify(legacy));
  await fs.rename(manifest, pending);
  await fs.writeFile(manifest, JSON.stringify({ items: prior }));
  await assert.rejects(archive.recoverArchive(domain), /--legacy-stopped/);
  assert.deepEqual(await items(pending), complete);
  await archive.recoverArchive(domain, { legacyStopped: true });
  assert.deepEqual(await items(), complete);
});

test('recovery CLI requires the exact --legacy-stopped flag and reports a legacy repair once', async (t) => {
  const { domain, manifest, pending, two, save } = await fixture(t);
  const run = (...args) => spawnSync(process.execPath, ['scripts/recover-archive.js', domain, ...args],
    { cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 10000 });
  async function snapshot(dir = domain) {
    const tree = {};
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      tree[entry.name] = entry.isDirectory() ? await snapshot(file) : await fs.readFile(file);
    }
    return tree;
  }

  const prior = await fs.readFile(manifest);
  save('two');
  const metadata = path.join(two, 'metadata.json');
  const legacy = JSON.parse(await fs.readFile(metadata, 'utf8'));
  delete legacy.file_sizes;
  await fs.writeFile(metadata, JSON.stringify(legacy));
  const partial = path.join(domain, 'undated-partial');
  await fs.mkdir(partial);
  const complete = await snapshot();
  await fs.rename(manifest, pending);
  await fs.writeFile(manifest, prior);
  const before = await snapshot();

  for (const [args, message] of [
    [[], /Stop older writers.*--legacy-stopped/],
    [['--legacy-stoppedd'], /Usage:.*--legacy-stopped/]
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.equal(result.stdout, '');
    assert.deepEqual(await snapshot(), before);
  }
  for (const recovered of [[two], []]) {
    const result = run('--legacy-stopped');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), { recovered, skipped: [partial] });
    assert.deepEqual(await snapshot(), complete);
  }
});

test('recovery checks for truncated content and missing media, then adds repaired copies by path', async (t) => {
  const { domain, root, manifest, items } = await fixture(t);
  const prior = await items();
  const post = { url: 'https://archive.example/one', title: 'one', date: null };
  const payload = {
    metadata: post, markdown: 'one\nmore', html: '<p>one</p>',
    mediaFiles: [{ fileName: 'image.png', buffer: Buffer.from('synthetic') }]
  };
  const save = () => archive.persist(post, payload, root, 'markdown');
  const dirs = [await save(), await save(), await save()];
  const all = await items();
  const files = [
    path.join(dirs[0], 'index.md'),
    path.join(dirs[1], 'original.html'),
    path.join(dirs[2], 'media', 'image.png')
  ];
  const contents = await Promise.all(files.map(file => fs.readFile(file)));
  await fs.truncate(files[0], contents[0].length - 5);
  await fs.truncate(files[1], 2);
  await fs.unlink(files[2]);
  await fs.writeFile(manifest, JSON.stringify({ items: prior, extra: 'preserve' }));
  assert.deepEqual((await archive.recoverArchive(domain)).skipped.sort(), dirs);
  assert.deepEqual(await items(), prior);
  for (const [i, file] of files.entries()) await fs.writeFile(file, contents[i]);
  assert.deepEqual((await archive.recoverArchive(domain)).recovered.sort(), dirs);
  assert.deepEqual((await archive.recoverArchive(domain)).recovered, []);
  assert.equal(JSON.parse(await fs.readFile(manifest)).extra, 'preserve');
  assert.deepEqual((await items()).sort(byPath), all.sort(byPath));
  function byPath(a, b) { return a.path.localeCompare(b.path); }
});

test('recovery includes expanded years from the writer exactly once', async (t) => {
  const { root, domain, manifest, pending, items } = await fixture(t);
  const prior = await fs.readFile(manifest);
  const dirs = [];
  for (const date of ['9999-12-31T23:59:59-01:00', '0000-01-01T00:00:00+01:00']) {
    const post = { url: 'https://archive.example/news', title: 'News', date };
    dirs.push(await archive.persist(post, { metadata: post, markdown: 'News' }, root, 'markdown'));
  }
  const expected = await items();
  await fs.rename(manifest, pending);
  await fs.writeFile(manifest, prior);
  const result = await archive.recoverArchive(domain, { legacyStopped: true });
  assert.deepEqual(result.recovered.sort(), dirs.sort());
  assert.deepEqual((await archive.recoverArchive(domain)).recovered, []);
  assert.deepEqual((await items()).map(item => item.path).sort(), expected.map(item => item.path).sort());
});

test('recovery preserves both manifests if publishing the repair fails', async (t) => {
  const { domain, manifest, pending, save } = await fixture(t);
  save('two', 'manifest');
  const [current, proposed] = await Promise.all([fs.readFile(manifest), fs.readFile(pending)]);
  const rename = fs.rename;
  t.mock.method(fs, 'rename', (from, to) => {
    if (to === manifest) throw new Error('publish failed');
    return rename(from, to);
  });
  await assert.rejects(archive.recoverArchive(domain), /publish failed/);
  assert.deepEqual(await fs.readFile(manifest), current);
  assert.deepEqual(await fs.readFile(pending), proposed);
});

function failRecoveryCleanup(t, pending, busyTempPrefix) {
  const { rm, unlink } = fs;
  t.mock.method(fs, 'rm', async (file, options) => {
    if (busyTempPrefix && file.startsWith(busyTempPrefix)) throw new Error('repair temp busy');
    if (path.basename(file).startsWith('.lock-')) throw new Error('retired lock busy');
    return rm(file, options);
  });
  t.mock.method(fs, 'unlink', async file => {
    if (file === pending) throw new Error('reservation busy');
    return unlink(file);
  });
}

test('a partial repair write keeps its original error and reports each cleanup failure', async (t) => {
  const { root, domain, manifest, pending } = await fixture(t);
  const before = await fs.readFile(manifest);
  const post = { url: 'https://archive.example/report', title: 'Report', date: '+010001-02-03T00:00:00Z' };
  const dir = await archive.persist(post, { metadata: post, markdown: 'Report' }, root, 'markdown');
  await fs.writeFile(manifest, before);

  const failure = Object.assign(new Error('repair write failed'), { code: 'ENOSPC' });
  const { open } = fs;
  t.mock.method(fs, 'open', async (file, flags) => {
    const handle = await open(file, flags);
    if (file.startsWith(manifest + '.')) {
      t.mock.method(handle, 'writeFile', async () => {
        await handle.write('{');
        throw failure;
      });
    }
    return handle;
  });
  failRecoveryCleanup(t, pending, manifest + '.');
  try {
    await assert.rejects(archive.recoverArchive(domain), err => err === failure);
  } finally {
    t.mock.restoreAll();
  }
  assert.match(failure.cleanupWarning, /repair temp busy/);
  assert.match(failure.cleanupWarning, /reservation busy/);
  assert.match(failure.cleanupWarning, /retired lock busy/);
  assert.deepEqual(await fs.readFile(manifest), before);
  await assert.rejects(fs.stat(path.join(domain, '.index.lock')), { code: 'ENOENT' });
  assert.deepEqual((await archive.recoverArchive(domain, { legacyStopped: true })).recovered, [dir]);
  assert.deepEqual((await archive.recoverArchive(domain)).recovered, []);
});

test('recovery leaves a colliding temporary file intact through cleanup and retry', async (t) => {
  const { domain, manifest, pending, two, save } = await fixture(t);
  const before = await fs.readFile(manifest);
  save('two');
  const complete = await fs.readFile(manifest);
  await fs.writeFile(manifest, before);
  const id = crypto.randomUUID();
  const other = `${manifest}.${id}`;
  await fs.writeFile(other, 'other writer', { flag: 'wx' });
  t.mock.method(crypto, 'randomUUID', () => id);
  syncBuiltinESMExports();
  try {
    failRecoveryCleanup(t, pending);
    await assert.rejects(archive.recoverArchive(domain), {
      code: 'EEXIST', path: other, cleanupWarning: /reservation busy.*retired lock busy/
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await fs.readFile(manifest), before);
  assert.equal(await fs.readFile(pending, 'utf8'), '');
  await assert.rejects(fs.stat(path.join(domain, '.index.lock')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(other, 'utf8'), 'other writer');
  assert.deepEqual((await archive.recoverArchive(domain, { legacyStopped: true })).recovered, [two]);
  assert.deepEqual((await archive.recoverArchive(domain)).recovered, []);
  assert.deepEqual(await fs.readFile(manifest), complete);
  await assert.rejects(fs.stat(pending), { code: 'ENOENT' });
  assert.equal(await fs.readFile(other, 'utf8'), 'other writer');
});
