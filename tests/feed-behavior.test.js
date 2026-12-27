import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs, { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { installPublicNetwork } from '../testing/public-network.js';
import { discover } from '../scripts/discovery-engine.js';
import { download } from '../scripts/download-engine.js';

const article = (title) => `<html><title>${title}</title><article><h1>${title}</h1><p>${
  'A local article preserves readable content for selective archival. '.repeat(30)
}</p></article></html>`;
const atom = (entry) => `<feed xmlns="http://www.w3.org/2005/Atom"><title>Fixture</title>
  <id>urn:fixture:feed</id><updated>2024-01-01T00:00:00Z</updated><author><name>Fixture</name></author>
  <entry><id>urn:fixture:entry</id><title>Selected article</title><updated>2024-01-01T00:00:00Z</updated>${entry}</entry></feed>`;
const rss = (items) => `<rss><channel>${items.map(({ title, url, date, tag }) =>
  `<item><title>${title}</title><link>${url}</link>${date ? `<pubDate>${date}</pubDate>` : ''}${
    tag ? `<category>${tag}</category>` : ''}</item>`).join('')}</channel></rss>`;

async function fixture(t, routes) {
  const requests = [];
  installPublicNetwork(t.mock);
  const server = createServer((req, res) => {
    requests.push(req.url);
    const route = routes[req.url];
    res.writeHead(route?.status ?? (route ? 200 : 404), {
      'Content-Type': route?.type || 'text/html'
    });
    res.end(route?.body ?? 'Missing fixture');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const output = await mkdtemp(path.join(os.tmpdir(), 'ultrascrape-behavior-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  return { origin: `http://fixture.test:${server.address().port}`, output, requests };
}

for (const [name, links] of [
  ['self and enclosure before HTML', '<link rel="self" type="application/atom+xml" href="/entry.xml"/><link rel="enclosure" type="audio/mpeg" href="/audio.mp3"/><link rel="alternate" type="text/html" href="/article"/>'],
  ['omitted relation', '<link rel="self" href="/entry.xml"/><link href="/article"/>'],
  ['HTML after a non-HTML alternate', '<link rel="alternate" type="application/pdf" href="/paper.pdf"/><link rel="alternate" type="application/xhtml+xml" href="/article"/>'],
  ['relative article', '<link rel="alternate" href="article"/>']
]) {
  test(`Atom discovery selects the article: ${name}`, async (t) => {
    const { origin, output, requests } = await fixture(t, {
      '/feed': { body: atom(links) }, '/article': { body: article('Selected article') }
    });
    const result = await discover(`${origin}/feed`);
    assert.deepEqual(result.posts.map(({ url }) => url), [`${origin}/article`]);
    assert.equal(result.summary.totalPosts, 1);
    requests.length = 0;
    const downloaded = await download(`${origin}/feed`, { output, delay: 0, noMedia: true });
    assert.deepEqual(downloaded.summary, { attempted: 1, succeeded: 1 });
    assert.deepEqual(requests, ['/feed', '/article']);
    assert.match(await readFile(path.join(downloaded.results[0].path, 'index.md'), 'utf8'), /local article/);
  });
}

test('Atom entries with only self/enclosure links do not become article downloads', async (t) => {
  const { origin, output, requests } = await fixture(t, {
    '/feed': { body: atom('<content type="text">Inline entry</content><link rel="self" href="/entry.xml"/><link rel="enclosure" href="/audio.mp3"/>') }
  });
  const result = await download(`${origin}/feed`, { output, delay: 0, noMedia: true });
  assert.deepEqual(result.summary, { attempted: 0, succeeded: 0 });
  assert.deepEqual(requests, ['/feed']);
});

for (const categories of ['<category term="Research"/>', '<category term="Research"/><category term="News"/>']) {
  test(`Atom category filters preserve terms (${categories.includes('News') ? 'multiple' : 'single'})`, async (t) => {
    const { origin, output, requests } = await fixture(t, {
      '/feed': { body: atom(`<link href="/article"/>${categories}`) },
      '/article': { body: article('Selected article') }
    });
    const result = await download(`${origin}/feed`, {
      output, delay: 0, noMedia: true, filters: { tags: ['RESEARCH'] }
    });
    assert.deepEqual(result.summary, { attempted: 1, succeeded: 1 });
    assert.deepEqual(requests, ['/feed', '/article']);
    const metadata = JSON.parse(await readFile(path.join(result.results[0].path, 'metadata.json'), 'utf8'));
    assert.deepEqual(metadata.tags, categories.includes('News') ? ['Research', 'News'] : ['Research']);
  });
}

test('RSS excerpts collapse actual whitespace without removing letters or backslashes', async (t) => {
  const text = 'Patterns in nature\tretain\nnewlines and C:\\notes';
  const { origin } = await fixture(t, {
    '/feed': { body: `<rss><channel><item><title>Excerpt</title><link>/article</link><description><![CDATA[${text}]]></description></item></channel></rss>` }
  });
  assert.equal((await discover(`${origin}/feed`)).posts[0].excerpt, 'Patterns in nature retain newlines and C:\\notes');
});

test('Atom text summaries with attributes are extracted instead of crashing discovery', async (t) => {
  const { origin } = await fixture(t, {
    '/feed': { body: atom('<link href="/article"/><summary type="text">Patterns in nature</summary>') }
  });
  assert.equal((await discover(`${origin}/feed`)).posts[0].excerpt, 'Patterns in nature');
});

test('single RSS categories with a domain attribute retain their text', async (t) => {
  const { origin } = await fixture(t, {
    '/feed': { body: '<rss><channel><item><title>Research</title><link>/article</link><category domain="https://example.test/topics">Research</category></item></channel></rss>' }
  });
  assert.deepEqual((await discover(`${origin}/feed`)).posts[0].tags, ['Research']);
});

test('combined filters select before the download cap and never fetch excluded articles', async (t) => {
  const items = [
    { title: 'Old', url: '/old', date: '2023-01-01', tag: 'research' },
    { title: 'Other tag', url: '/other', date: '2024-02-01', tag: 'news' },
    { title: 'Not selected', url: '/excluded', date: '2024-02-01', tag: 'research' },
    { title: 'Selected', url: '/selected', date: '2024-03-01', tag: 'Research' },
    { title: 'Capped', url: '/capped', date: '2024-04-01', tag: 'research' }
  ];
  const { origin, output, requests } = await fixture(t, {
    '/feed': { body: rss(items) }, '/selected': { body: article('Selected') }
  });
  const result = await download(`${origin}/feed`, {
    output, delay: 0, noMedia: true, limit: 1,
    filters: {
      dateRange: { start: '2024-01-01', end: '2024-12-31' }, tags: ['RESEARCH'],
      urls: [`${origin}/selected`, `${origin}/capped`], limit: 2
    }
  });
  assert.deepEqual(result.summary, { attempted: 1, succeeded: 1 });
  assert.equal(result.results[0].url, `${origin}/selected`);
  assert.deepEqual(requests, ['/feed', '/selected']);
});

test('a failed article is reported while later articles still reach the manifest', async (t) => {
  const { origin, output, requests } = await fixture(t, {
    '/feed': { body: rss([
      { title: 'First', url: '/first' }, { title: 'Missing', url: '/missing' }, { title: 'Last', url: '/last' }
    ]) },
    '/first': { body: article('First') }, '/last': { body: article('Last') }
  });
  const result = await download(`${origin}/feed`, { output, delay: 0, noMedia: true });
  assert.deepEqual(result.summary, { attempted: 3, succeeded: 2 });
  assert.deepEqual(result.results.map(({ status }) => status), ['success', 'failed', 'success']);
  assert.match(result.results[1].error, /404/);
  assert.deepEqual(requests, ['/feed', '/first', '/missing', '/last']);
  const manifest = JSON.parse(await readFile(path.join(output, 'fixture.test', 'index.json'), 'utf8'));
  assert.deepEqual(manifest.items.map(({ url }) => url), [`${origin}/first`, `${origin}/last`]);
  assert.match(await readFile(path.join(result.results[2].path, 'index.md'), 'utf8'), /local article/);
});

for (const response of [{ status: 404, body: 'No feed' }, { body: '<html>Not a feed</html>' }]) {
  test(`broken linked feed falls back to the original page (${response.status || 'non-feed'})`, async (t) => {
    const { origin, requests } = await fixture(t, {
      '/page': { body: '<html><head><title>Fallback page</title><link type="application/rss+xml" href="/broken"/></head></html>' },
      '/broken': response
    });
    const result = await discover(`${origin}/page`);
    assert.equal(result.summary.discoveryMethod, 'single-page');
    assert.equal(result.posts[0].title, 'Fallback page');
    assert.equal(result.posts[0].url, `${origin}/page`);
    assert.deepEqual(requests, ['/page', '/broken']);
  });
}

test('HTML discovery extracts linked Atom feeds and single-page metadata fallbacks', async (t) => {
  const { origin } = await fixture(t, {
    '/atom-linked': {
      body: '<html><head><link rel="alternate" type="application/atom+xml" href="/atom.xml"></head><body></body></html>'
    },
    '/atom.xml': { body: atom('<link href="/article"/>') },
    '/og-page': {
      body: '<!doctype html><html><head><title>Ignored title</title>' +
        '<meta property="og:title" content="OG Title">' +
        '<meta property="article:published_time" content="2024-05-01T00:00:00Z">' +
        '<meta property="article:tag" content="alpha"><meta property="article:tag" content="">' +
        '<meta property="article:tag" content="beta">' +
        '<meta property="og:description" content="OG Excerpt"></head>' +
        '<body><time datetime="2023-01-01">Earlier</time></body></html>'
    },
    '/fallback-page': {
      body: '<!doctype html><html><head><title>Plain &amp; Simple</title>' +
        '<meta name="description" content="Meta Excerpt"></head>' +
        '<body><time datetime="2024-06-15">June 15</time></body></html>'
    }
  });

  const linked = await discover(`${origin}/atom-linked`);
  assert.equal(linked.summary.discoveryMethod, 'linked-feed');
  assert.equal(linked.posts[0].url, `${origin}/article`);

  const og = await discover(`${origin}/og-page`);
  assert.equal(og.summary.discoveryMethod, 'single-page');
  assert.deepEqual(og.posts[0], {
    url: `${origin}/og-page`,
    title: 'OG Title',
    date: '2024-05-01T00:00:00Z',
    tags: ['alpha', 'beta'],
    excerpt: 'OG Excerpt',
    author: null
  });

  const fallback = await discover(`${origin}/fallback-page`);
  assert.equal(fallback.summary.discoveryMethod, 'single-page');
  assert.deepEqual(fallback.posts[0], {
    url: `${origin}/fallback-page`,
    title: 'Plain & Simple',
    date: '2024-06-15',
    tags: [],
    excerpt: 'Meta Excerpt',
    author: null
  });
});

test('HTML discovery matches RSS and Atom link types case-insensitively in document order', async (t) => {
  const { origin } = await fixture(t, {
    '/rss-mixed': {
      body: '<html><head><link rel="alternate" type="Application/RSS+XML" href="/rss.xml"></head></html>'
    },
    '/atom-upper': {
      body: '<html><head><link rel="alternate" type="APPLICATION/ATOM+XML" href="/atom.xml"></head></html>'
    },
    '/rss-before-atom': {
      body: '<html><head>' +
        '<link rel="alternate" type="Application/RSS+XML" href="/rss.xml">' +
        '<link rel="alternate" type="application/atom+xml" href="/atom.xml">' +
        '</head></html>'
    },
    '/rss.xml': { body: rss([{ title: 'RSS article', url: '/rss-article' }]) },
    '/atom.xml': { body: atom('<link href="/atom-article"/>') }
  });

  const mixedRss = await discover(`${origin}/rss-mixed`);
  assert.equal(mixedRss.summary.discoveryMethod, 'linked-feed');
  assert.equal(mixedRss.posts[0].url, `${origin}/rss-article`);

  const upperAtom = await discover(`${origin}/atom-upper`);
  assert.equal(upperAtom.summary.discoveryMethod, 'linked-feed');
  assert.equal(upperAtom.posts[0].url, `${origin}/atom-article`);

  const ordered = await discover(`${origin}/rss-before-atom`);
  assert.equal(ordered.summary.discoveryMethod, 'linked-feed');
  assert.equal(ordered.posts[0].url, `${origin}/rss-article`);
});

test('HTML discovery ignores inert template content for feed links and metadata', async (t) => {
  const { origin, requests } = await fixture(t, {
    '/page': {
      body: '<!doctype html><html><head>' +
        '<template>' +
        '<link rel="alternate" type="application/rss+xml" href="/template-feed.xml">' +
        '<meta property="og:title" content="Template Title">' +
        '<meta property="article:published_time" content="2020-01-01T00:00:00Z">' +
        '<meta property="article:tag" content="template-tag">' +
        '<meta name="description" content="Template Excerpt">' +
        '<title>Template Doc Title</title>' +
        '<time datetime="2020-02-02">Old</time>' +
        '</template>' +
        '<title>Active Page Title</title>' +
        '<meta name="description" content="Active Excerpt">' +
        '</head><body><time datetime="2024-07-04">July 4</time></body></html>'
    },
    '/template-feed.xml': { body: rss([{ title: 'Should not fetch', url: '/ignored' }]) }
  });

  const result = await discover(`${origin}/page`);
  assert.equal(result.summary.discoveryMethod, 'single-page');
  assert.deepEqual(requests, ['/page']);
  assert.deepEqual(result.posts[0], {
    url: `${origin}/page`,
    title: 'Active Page Title',
    date: '2024-07-04',
    tags: [],
    excerpt: 'Active Excerpt',
    author: null
  });
});

test('download counts a published article and reports retired lock cleanup in JSON and stderr', async (t) => {
  const { origin, output } = await fixture(t, { '/news': { body: article('News') } });
  t.mock.method(fs, 'rm', async (file, options) => {
    if (path.basename(file).startsWith('.lock-')) throw Object.assign(new Error('cleanup failed'), { code: 'EIO' });
    return rm(file, options);
  });
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  const result = await download(origin + '/news', { output, delay: 0, noMedia: true });
  assert.deepEqual(result.summary, { attempted: 1, succeeded: 1 });
  const [entry] = result.results;
  assert.equal(entry.status, 'success');
  assert.equal(entry.path, path.join(output, 'fixture.test', 'undated-news'));
  const manifest = JSON.parse(await readFile(path.join(output, 'fixture.test', 'index.json'), 'utf8'));
  assert.deepEqual(manifest.items.map(item => item.path), [entry.path]);
  assert.match(entry.cleanupWarning, /released.*retired.*EIO/i);
  const log = stderr.mock.calls.map(call => call.arguments[0]).join('');
  assert.match(log, /WARNING.*saved/i);
  assert.ok(log.includes(entry.cleanupWarning));
  assert.doesNotMatch(log, /ERROR downloading/);
});
