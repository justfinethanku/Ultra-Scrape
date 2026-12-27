import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';

const source = readFileSync(new URL('../scripts/download-engine.js', import.meta.url), 'utf8')
  .replace(/^import .*;$/gm, '')
  .replace('export async function download', 'async function download');
const posts = ['first', 'middle', 'last'].map((title, i) => ({
  title, url: 'https://fixture.invalid/' + title, tags: ['News'],
  date: i === 1 ? null : '2024-01-01'
}));

async function cli(args, middle = 'sample', feed = posts) {
  const fetched = [], saved = [], savedHtml = [], delays = [];
  let code = 0, discoveries = 0, stdout = '', stderr = '';
  await runInNewContext(source, {
    process: {
      argv: ['node', 'download-engine.js', 'https://fixture.invalid/feed', ...args],
      stderr: { write: chunk => { stderr += chunk; } },
      stdout: { write: chunk => { stdout += chunk; } },
      exit: n => { code = n; }
    },
    console: { error: message => { stderr += message; } },
    setTimeout(resolve, ms) { delays.push(ms); resolve(); },
    validateUrl: url => url,
    discover() { discoveries++; return { posts: feed }; },
    fetchResource(url) {
      fetched.push(url);
      return { data: url === posts[1].url ? middle : 'sample' };
    },
    JSDOM, Readability, TurndownService, URL,
    persist(post, { markdown, html }, output, format, options) {
      saved.push([post.title, markdown]);
      savedHtml.push(html);
      const path = output + '/' + post.title;
      return options?.withDetails ? { path } : path;
    }
  });
  return { code, discoveries, fetched, saved, savedHtml, delays, stderr, json: stdout && JSON.parse(stdout) };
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

for (const media of ['<video controls src="movie.webm"></video>', '<audio><source src="clip.ogg"></audio>']) {
  test('preserve media-only article HTML for ' + media, async () => {
    const r = await cli(['--no-media'], '<article>' + media + '</article>', [posts[1]]);
    assert.equal(r.json.summary.succeeded, 1);
    assert.match(r.savedHtml[0], /src="(?:movie.webm|clip.ogg)"/);
    assert.deepEqual(r.fetched, [posts[1].url]);
  });
}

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
