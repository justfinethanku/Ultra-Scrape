import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { persist } from '../scripts/archive.js';

async function archive(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ultrascrape-persist-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const domain = path.join(root, 'archive.example');
  const manifest = path.join(domain, 'index.json');
  const items = async () => JSON.parse(await fs.readFile(manifest, 'utf8')).items;
  const save = (id, text, mediaFiles = []) => {
    const post = { url: `https://archive.example/${id}`, title: id === 'a' ? 'Bulletin!' : 'Bulletin?', date: null };
    return persist(post, {
      metadata: { ...post, title: text },
      markdown: text,
      html: `<p>${text}</p>`,
      mediaFiles
    }, root, 'markdown');
  };
  return { root, domain, manifest, items, save };
}

test('colliding slugs and repeat saves keep each manifest entry and its files together', async (t) => {
  const { domain, items, save } = await archive(t);
  const image = { fileName: 'image-001.png', buffer: Buffer.from([1, 2, 3]) };
  const first = await save('a', 'First', [image]);
  const second = await save('b', 'Second');
  const retry = await save('a', 'Revision');
  assert.equal(first, path.join(domain, 'undated-bulletin'));
  assert.equal(second, `${first}-2`);
  assert.equal(retry, `${first}-3`);
  assert.deepEqual(await fs.readFile(path.join(first, 'media', image.fileName)), image.buffer);
  assert.deepEqual(await fs.readdir(path.join(retry, 'media')), []);
  const entries = await items();
  assert.deepEqual(entries.map(entry => entry.path), [first, second, retry]);
  for (const entry of entries) {
    const read = name => fs.readFile(path.join(entry.path, name), 'utf8');
    const meta = JSON.parse(await read('metadata.json'));
    assert.equal(meta.url, entry.url);
    assert.equal(meta.output_dir, entry.path);
    assert.equal(meta.saved_at, entry.saved_at);
    assert.equal(meta.title, entry.title);
    assert.equal(await read('original.html'), `<p>${entry.title}</p>`);
    assert.ok((await read('index.md')).endsWith(`\n\n${entry.title}\n`));
  }
});

test('file_sizes records the bytes saved for Markdown with frontmatter, HTML and each attachment', async (t) => {
  const { save } = await archive(t);
  const text = 'Café 🌊';
  const backing = Buffer.alloc(5, 0xaa);
  backing.set([0x00, 0xff, 0x80], 1);
  const slice = backing.subarray(1, 4);
  const dir = await save('a', text, [
    { fileName: 'empty.bin', buffer: Buffer.alloc(0) },
    { fileName: 'slice.bin', buffer: slice }
  ]);
  const read = (...parts) => fs.readFile(path.join(dir, ...parts));
  const meta = JSON.parse(await read('metadata.json'));
  const markdown = await read('index.md');
  const html = await read('original.html');
  const empty = await read('media', 'empty.bin');
  const binary = await read('media', 'slice.bin');
  assert.ok(markdown.toString().startsWith('---\n'));
  assert.ok(markdown.toString().endsWith(`\n---\n\n${text}\n`));
  assert.equal(html.toString(), `<p>${text}</p>`);
  assert.equal(empty.length, 0);
  assert.deepEqual(binary, slice);
  assert.deepEqual(meta.file_sizes, {
    markdown: markdown.length,
    html: html.length,
    media: { 'empty.bin': empty.length, 'slice.bin': binary.length }
  });
});

test('both unindexed directories and missing paths in the manifest keep their names', async (t) => {
  const { domain, manifest, save } = await archive(t);
  const base = path.join(domain, 'undated-bulletin');
  await fs.mkdir(base, { recursive: true });
  await fs.writeFile(path.join(base, 'index.md'), 'Existing article');
  const existing = { url: 'https://archive.example/previous', path: `${base}-2` };
  await fs.writeFile(manifest, JSON.stringify({ items: [existing] }));
  assert.equal(await save('a', 'New article'), `${base}-3`);
  assert.equal(await fs.readFile(path.join(base, 'index.md'), 'utf8'), 'Existing article');
});

test('the source URL stays consistent when extracted metadata omits it', async (t) => {
  const { root, items } = await archive(t);
  const post = { url: 'https://archive.example/post', title: 'Post' };
  const dir = await persist(post, { metadata: { title: 'Post' }, markdown: 'Text' }, root, 'markdown');
  assert.equal((await items())[0].url, post.url);
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'metadata.json'), 'utf8')).url, post.url);
  assert.ok((await fs.readFile(path.join(dir, 'index.md'), 'utf8')).includes(`source_url: "${post.url}"\n`));
});

test('a damaged manifest survives a save attempt byte for byte', async (t) => {
  const { domain, manifest, save } = await archive(t);
  await fs.mkdir(domain);
  for (const contents of ['{"items":[', '{"items":{}}']) {
    await fs.writeFile(manifest, contents);
    await assert.rejects(save('a', 'Attempt'));
    assert.equal(await fs.readFile(manifest, 'utf8'), contents);
    assert.deepEqual(await fs.readdir(domain), ['index.json']);
  }
});

for (const target of ['original.html', 'index.json']) {
  test(`an interrupted ${target} write leaves the first save intact and allows retry`, async (t) => {
    const { domain, manifest, items, save } = await archive(t);
    const first = await save('a', 'First');
    const before = await fs.readFile(manifest, 'utf8');
    const writeFile = fs.writeFile;
    const mock = t.mock.method(fs, 'writeFile', async (file, data, options) => {
      if (path.basename(file).includes(target) && data.length) {
        await writeFile(file, data.slice(0, 5), options);
        throw new Error('interrupted write');
      }
      return writeFile(file, data, options);
    });
    await assert.rejects(save('a', 'Interrupted'), /interrupted write/);
    mock.mock.restore();
    assert.equal(await fs.readFile(manifest, 'utf8'), before);
    assert.equal(await fs.readFile(path.join(first, 'original.html'), 'utf8'), '<p>First</p>');
    assert.deepEqual((await fs.readdir(domain)).sort(), ['index.json', path.basename(first)]);
    await save('a', 'Retry');
    assert.deepEqual((await items()).map(entry => entry.title), ['First', 'Retry']);
  });
}

test('a failed manifest rename rolls back the new article and releases the reservation', async (t) => {
  const { domain, manifest, items, save } = await archive(t);
  const first = await save('a', 'First');
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === manifest) throw new Error('rename failed');
    return rename(from, to);
  });
  await assert.rejects(save('b', 'Second'), /rename failed/);
  mock.mock.restore();
  assert.deepEqual((await fs.readdir(domain)).sort(), ['index.json', path.basename(first)]);
  assert.deepEqual((await items()).map(entry => entry.path), [first]);
  assert.equal(await save('b', 'Retry'), `${first}-2`);
});

test('concurrent saves to one domain retain every successful entry', async (t) => {
  const { items, save } = await archive(t);
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const paths = await Promise.all(ids.map(id => save(id, id)));
  const entries = await items();
  assert.equal(entries.length, ids.length);
  assert.equal(new Set(paths).size, ids.length);
  assert.deepEqual(new Set(entries.map(entry => entry.path)), new Set(paths));
  assert.deepEqual(entries.map(entry => entry.title).sort(), ids);
});
