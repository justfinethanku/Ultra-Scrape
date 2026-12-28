import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import { extension as mimeExtension } from 'mime-types';
import TurndownService from 'turndown';

const source = readFileSync(new URL('../scripts/download-engine.js', import.meta.url), 'utf8')
  .replace(/^import .*;$/gm, '')
  .replace('export async function download', 'async function download');
const posts = ['first', 'middle', 'last'].map((title, i) => ({
  title, url: 'https://fixture.invalid/' + title, tags: ['News'],
  date: i === 1 ? null : '2024-01-01'
}));

async function cli(args, middle = 'sample', feed = posts, media = {}, persistErrors = {}) {
  const fetched = [], saved = [], payloads = [], delays = [];
  let code = 0, discoveries = 0, stdout = '', stderr = '';
  const log = message => { stderr += message + '\n'; };
  await runInNewContext(source, {
    process: {
      argv: ['node', 'download-engine.js', 'https://fixture.invalid/feed', ...args],
      stderr: { write: chunk => { stderr += chunk; } },
      stdout: { write: chunk => { stdout += chunk; } },
      exit: n => { code = n; }
    },
    console: { error: log, warn: log },
    setTimeout(resolve, ms) { delays.push(ms); resolve(); },
    validateUrl: (value, base) => new URL(value, base).href,
    discover() { discoveries++; return { posts: feed }; },
    fetchResource(url, { binary } = {}) {
      fetched.push(url);
      if (binary) {
        if (!media[url]) throw new Error('Missing media fixture');
        return media[url];
      }
      return { data: url === posts[1].url ? middle : 'sample' };
    },
    JSDOM, Readability, TurndownService, URL, Buffer, path, mimeExtension,
    async persist(post, payload, output, format, options) {
      if (persistErrors[post.url]) throw persistErrors[post.url];
      saved.push([post.title, payload.markdown]);
      payloads.push(payload);
      const path = output + '/' + post.title;
      return options?.withDetails ? { path } : path;
    }
  });
  return { code, discoveries, fetched, saved, payloads, delays, stderr, json: stdout && JSON.parse(stdout) };
}

for (const key of ['urls', 'tags']) {
  test('an explicit empty ' + key + ' selection matches no articles', async () => {
    const r = await cli(['--filters', JSON.stringify({ [key]: [] })]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.fetched, []);
    assert.deepEqual(r.json, { summary: { attempted: 0, succeeded: 0 }, results: [] });
  });
}

for (const args of [
  ['--limit', '--no-media'], ['--output', '--no-media'], ['--format'],
  ['--limit', '-1'], ['--limit', '1junk'], ['--delay', 'bad'], ['--limt', '1'], ['--delay', '2147483648'],
  ...['null', '[]', '{"url":[]}', '{"limit":-1}', '{"tags":false}', '{"urls":"single"}', '{"tags":[42]}',
      '{"dateRange":{"start":"invalid"}}', '{"dateRange":{"from":"2024-01-01"}}',
      '{"dateRange":{"start":"2024-02-31"}}', '{"dateRange":{"end":"2023-02-29T23:00:00-03:00"}}', '{']
    .map(json => ['--filters', json])
]) {
  test('argument error before discovery for ' + args.join(' '), async () => {
    const r = await cli(args);
    assert.equal(r.code, 1, JSON.stringify(r.json));
    assert.equal(r.discoveries, 0);
    assert.equal(r.json, '');
    assert.match(r.stderr, /ERROR:/);
  });
}

for (const body of ['', ' \n\t', '<html><body>   </body></html>',
  '<video src=""></video>', '<audio><source src="  "></audio>', '<iframe src=""></iframe>', '<svg></svg>',
  '<html><head><title>Loading</title></head><body></body></html>']) {
  test('empty body ' + JSON.stringify(body) + ' fails individually and batch continues', async () => {
    const r = await cli(['--no-media'], body);
    assert.equal(r.code, 0);
    assert.deepEqual(r.json.summary, { attempted: 3, succeeded: 2 });
    assert.deepEqual(r.json.results.map(item => item.status), ['success', 'failed', 'success']);
    assert.match(r.json.results[1].error, /Empty (response body|article content)/);
    assert.deepEqual(r.saved, [['first', 'sample'], ['last', 'sample']]);
  });
}

test('CLI preserves a failed write and its cleanup warning and continues the batch', async () => {
  const error = 'index write failed';
  const cleanupWarning = 'retired lock removal failed';
  const r = await cli(['--no-media'], 'sample', posts, {}, {
    [posts[1].url]: Object.assign(new Error(error), { cleanupWarning })
  });
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.summary, { attempted: 3, succeeded: 2 });
  assert.deepEqual(r.json.results, [
    { url: posts[0].url, status: 'success', path: 'output/first' },
    { url: posts[1].url, status: 'failed', error, cleanupWarning },
    { url: posts[2].url, status: 'success', path: 'output/last' }
  ]);
  assert.deepEqual(r.saved, [['first', 'sample'], ['last', 'sample']]);
  assert.deepEqual(r.stderr.split('\n').filter(line => /^(ERROR|WARNING)/.test(line)), [
    `ERROR downloading ${posts[1].url}: ${error}`,
    `WARNING: Cleanup for ${posts[1].url}. ${cleanupWarning}`
  ]);
  assert.doesNotMatch(r.stderr, /\bSaved\b.*\bmiddle\b/i);
});

for (const media of ['<video controls src="movie.webm"></video>', '<audio><source src="clip.ogg"></audio>']) {
  test('preserve media-only article HTML for ' + media, async () => {
    const r = await cli(['--no-media'], '<article>' + media + '</article>', [posts[1]]);
    assert.equal(r.json.summary.succeeded, 1);
    assert.match(r.payloads[0].html, /src="(?:movie.webm|clip.ogg)"/);
    assert.deepEqual(r.fetched, [posts[1].url]);
  });
}

const full = 'https://fixture.invalid/full';
const preview = 'https://fixture.invalid/preview.png';
const lakeArticle = (extra = '') => '<article><p>Our survey boat measures the depth of the lake each spring.</p>' +
  '<picture><source srcset="/wide.webp 2x"><img alt="Lake" data-src="/full" ' +
  'data-lazy-src="/other.jpg" src="/preview.png" srcset="/dense.jpg 2x"></picture>' + extra + '</article>';
const png = { data: Buffer.from([0, 255, 42]), headers: { 'content-type': 'image/png' } };

for (const [name, extra, requests, available] of [
  ['prefers the lazy image', '', [full], full],
  ['reuses a saved fallback after a lazy download fails',
    '<img alt="View" src="/preview.png">', [full, preview], preview]
]) {
  test('CLI picture ' + name, async () => {
    const r = await cli([], lakeArticle(extra), [posts[1]], { [available]: png });
    assert.deepEqual(r.json.summary, { attempted: 1, succeeded: 1 }, r.stderr);
    assert.deepEqual(r.fetched, [posts[1].url, ...requests]);
    if (available === preview) assert.ok(r.stderr.includes('Image download failed ' + full));
    const { mediaFiles, html, markdown } = r.payloads[0];
    assert.equal(mediaFiles.length, 1);
    const [file] = mediaFiles;
    assert.equal(file.url, available);
    assert.deepEqual(file.buffer, png.data);
    assert.match(file.fileName, /^image-\d+\.png$/);
    const local = 'media/' + file.fileName;
    const doc = JSDOM.fragment(html);
    assert.equal(doc.querySelector('picture img').getAttribute('src'), local);
    assert.ok(markdown.includes('![Lake](' + local + ')'), markdown);
    assert.equal(doc.querySelector('source, [srcset], [data-src], [data-lazy-src]'), null, html);
  });
}

test('CLI picture keeps remote references with --no-media', async () => {
  const r = await cli(['--no-media'], lakeArticle(), [posts[1]], { [full]: png });
  assert.deepEqual(r.json.summary, { attempted: 1, succeeded: 1 }, r.stderr);
  assert.deepEqual(r.fetched, [posts[1].url]);
  const { mediaFiles, html, markdown } = r.payloads[0];
  assert.equal(mediaFiles.length, 0);
  const doc = JSDOM.fragment(html);
  assert.equal(doc.querySelector('picture img').getAttribute('src'), preview);
  assert.equal(doc.querySelector('picture img').getAttribute('data-src'), '/full');
  assert.equal(doc.querySelector('picture source').getAttribute('srcset'), 'https://fixture.invalid/wide.webp 2x');
  assert.ok(markdown.includes('![Lake](' + preview + ')'), markdown);
});

test('zero falls back to 20 articles and 1000 ms, and an explicit output directory is respected', async () => {
  const feed = Array.from({ length: 21 }, (_, i) => ({ ...posts[0], url: posts[0].url + i }));
  const r = await cli(['--delay', '0', '--limit', '0', '--format', 'markdown', '--output', 'chosen'], 'sample', feed);
  assert.deepEqual(r.json.summary, { attempted: 20, succeeded: 20 });
  assert.deepEqual(r.delays, Array(20).fill(1000));
  assert.equal(r.json.results[0].path, 'chosen/first');
});

for (const [filter, indices] of [
  [{ urls: [posts[2].url] }, [2]],
  [{ tags: ['NEWS'] }, [0, 1]],
  [{ dateRange: { start: '2024-02-29T23:00:00-03:00' } }, [1, 2]],
  [{ dateRange: { end: '2024-01-01' } }, [0, 1]]
]) {
  test('independently select articles by ' + JSON.stringify(filter), async () => {
    const feed = [posts[0], posts[1], { ...posts[2], tags: ['Newsletter'], date: '2024-03-01T02:00:00Z' }];
    const r = await cli(['--filters', JSON.stringify(filter)], 'sample', feed);
    assert.equal(r.code, 0);
    assert.deepEqual(r.fetched, indices.map(i => posts[i].url));
  });
}

test('exact matches, inclusive dates, undated posts and both caps', async () => {
  const filters = {
    tags: ['NEWS'], urls: [posts[1].url, posts[0].url],
    dateRange: { start: '2024-01-01', end: '2024-01-01' }, limit: 2
  };
  const run = (limit, count) => cli(['--delay', '2147483647', '--limit', limit, '--filters',
    JSON.stringify({ ...filters, limit: count })]);
  const both = await run('0', 2);
  assert.equal(both.code, 0);
  assert.deepEqual(both.fetched, [posts[0].url, posts[1].url]);
  assert.deepEqual(both.delays, [2147483647, 2147483647]);
  assert.deepEqual((await run('1', 2)).fetched, [posts[0].url]);
  assert.deepEqual((await run('2', 1)).fetched, [posts[0].url]);
});

const { collectImages, rewriteImageSources } = runInNewContext(
  source + '\n({ collectImages, rewriteImageSources })',
  { process: { argv: [] }, URL, validateUrl: (value, base) => new URL(value, base).href }
);
const url = 'https://paper.invalid/story';
const saved = [{ url: 'https://paper.invalid/finch.png', fileName: 'image-001.png' }];

for (const [name, markup] of [
  ['picture sources cannot override a saved fallback',
    '<picture><source media="(min-width: 20em)" srcset="/wide.webp 2x"><source srcset="/small.png"><img alt="Bird" src="/finch.png"></picture>'],
  ['a missing lazy image falls back to a previously saved src',
    '<img alt="Bird" data-src="/missing.png" src="/finch.png">'],
  ['a saved img srcset candidate can replace a missing src',
    '<img alt="Bird" src="/missing.png" srcset="/small.png 1x, /finch.png 2x">'],
  ['a saved picture candidate can replace a missing fallback',
    '<picture><source srcset="/finch.png 480w"><img alt="Bird" src="/missing.png"></picture>'],
  ['blank lazy attributes do not hide a saved src',
    '<img alt="Bird" data-src="  " data-lazy-src=" " src="/finch.png" srcset="/dense.png 2x">'],
]) {
  test(name, () => {
    const { document } = new JSDOM(markup, { url }).window;
    rewriteImageSources(document, saved);
    assert.equal(document.querySelector('img').getAttribute('src'), 'media/image-001.png');
    assert.equal(document.querySelector('[srcset], [data-src], [data-lazy-src]'), null);
    assert.equal(new TurndownService().turndown(document.body.innerHTML), '![Bird](media/image-001.png)');
  });
}

test('unmatched images and unrelated sources keep their original fallbacks', () => {
  const markup = '<img src="/finch.png"><section>' +
    '<picture><source srcset="/crop,/finch.png 2x"><img data-src="/twig.png" src="/leaf.png" srcset="/bud.png 1x"></picture>' +
    '<video><source src="/flight.mp4"></video></section>';
  const { document } = new JSDOM(markup, { url }).window;
  const before = document.body.innerHTML;
  const section = document.querySelector('section').innerHTML;
  rewriteImageSources(document, []);
  assert.equal(document.body.innerHTML, before);
  rewriteImageSources(document, saved);
  assert.equal(document.querySelector('section').innerHTML, section);
});

for (const [name, markup, expected] of [
  ['a comma in a width candidate',
    '<picture><source type="image/webp" srcset="/pier.webp 2x">' +
    '<img alt="Pier" sizes="100vw" srcset="/pier.jpg?resize=600,400 600w, /large.jpg 1200w"></picture>',
    '/pier.jpg?resize=600,400'],
  ['a tab before a density descriptor',
    '<img alt="Pier" srcset="/pier.jpg\t1x, /large.jpg 2x">', '/pier.jpg'],
]) {
  test('srcset-only image survives collection and rewriting with ' + name, () => {
    const text = '<p>' + 'The ferry crosses the sound at dawn. A pilot guides it into port. '.repeat(9) + '</p>';
    const article = new JSDOM('<article>' + text + markup + text + '</article>', { url });
    const parsed = new Readability(article.window.document).parse();
    const { document } = new JSDOM(parsed.content, { url }).window;
    const urls = Array.from(collectImages(document, url));
    assert.deepEqual(urls, [new URL(expected, url).href]);
    rewriteImageSources(document, [{ url: urls[0], fileName: 'image-001.jpg' }]);
    assert.equal(document.querySelector('img').getAttribute('src'), 'media/image-001.jpg');
    assert.equal(document.querySelector('[srcset]'), null);
    const markdown = new TurndownService().turndown(document.body.innerHTML);
    assert.ok(markdown.includes('![Pier](media/image-001.jpg)'));
  });
}

test('collection keeps one preferred image per tag and reuses a saved fallback without extra downloads', () => {
  const { document } = new JSDOM(
    '<img src="/finch.png"><picture><source srcset="/large.jpg 2x">' +
    '<img data-src="/missing.png" data-lazy-src="/other.jpg" src="/finch.png"></picture>' +
    '<img src="/finch.png" srcset="/tiny.png 1x">', { url }
  ).window;
  assert.deepEqual(Array.from(collectImages(document, url)), [saved[0].url, 'https://paper.invalid/missing.png']);
  rewriteImageSources(document, saved);
  assert.deepEqual([...document.images].map(img => img.getAttribute('src')), Array(3).fill('media/image-001.png'));
  assert.equal(document.querySelector('source'), null);
});
