import path from 'path';
import TurndownService from 'turndown';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import { extension as mimeExtension } from 'mime-types';
import { discover } from './discovery-engine.js';
import { persist } from './archive.js';
import { fetchResource, validateUrl } from './http.js';

const DEFAULT_DELAY = 1000;
const DEFAULT_LIMIT = 20;

export async function download(targetUrl, options = {}) {
  const url = validateUrl(targetUrl);
  const delay = options.delay ?? DEFAULT_DELAY;
  const limit = options.limit ?? DEFAULT_LIMIT;
  const noMedia = Boolean(options.noMedia);
  const format = options.format || 'markdown';
  const outputDir = options.output || 'output';
  const filters = options.filters || {};

  if (format !== 'markdown') {
    throw new Error(`Unsupported format: ${format}. Only markdown (aka Mike Dion files) is supported right now.`);
  }

  const discovery = await discover(url, {
    limit: options.discoveryLimit || 50, allowPrivateNetwork: options.allowPrivateNetwork
  });
  const posts = applyFilters(discovery.posts, filters, limit);

  logProgress(`Prepared ${posts.length} items for download (limit ${limit})`);

  const results = [];
  for (let i = 0; i < posts.length; i++) {
    const post = posts[i];
    await sleep(delay);
    logProgress(`[${i + 1}/${posts.length}] ${post.title}`);
    let result;
    try {
      // Only the user-named single-page source gets allowPrivateNetwork; feed entries and media never inherit it.
      const html = await fetchHtml(post.url, {
        allowPrivateNetwork: options.allowPrivateNetwork === true &&
          discovery.summary.discoveryMethod === 'single-page' && post.url === url
      });
      const { markdown, metadata, mediaFiles, html: cleanedHtml } = await processHtml(
        html,
        post,
        { noMedia }
      );
      const payload = { markdown, metadata, mediaFiles, html: cleanedHtml };
      const saved = await persist(post, payload, outputDir, format, { withDetails: true });
      result = { url: post.url, status: 'success', ...saved };
    } catch (err) {
      logError(`ERROR downloading ${post.url}: ${err.message}`);
      result = { url: post.url, status: 'failed', error: err.message };
      if (err.cleanupWarning) result.cleanupWarning = err.cleanupWarning;
    }
    results.push(result);
    if (result.cleanupWarning) {
      const context = result.path ? `Saved ${result.path}` : `Cleanup for ${post.url}`;
      console.warn(`WARNING: ${context}. ${result.cleanupWarning}`);
    }
  }

  return {
    summary: {
      attempted: posts.length,
      succeeded: results.filter((r) => r.status === 'success').length
    },
    results
  };
}

async function fetchHtml(url, options) {
  const resp = await fetchResource(url, options);
  if (!resp.data || !resp.data.trim()) throw new Error('Empty response body');
  return resp.data;
}

function applyFilters(posts, filters, hardLimit) {
  let filtered = Array.isArray(posts) ? [...posts] : [];
  if (filters?.dateRange?.start) {
    const start = new Date(filters.dateRange.start).getTime();
    filtered = filtered.filter((p) => !p.date || new Date(p.date).getTime() >= start);
  }
  if (filters?.dateRange?.end) {
    const end = new Date(filters.dateRange.end).getTime();
    filtered = filtered.filter((p) => !p.date || new Date(p.date).getTime() <= end);
  }
  if (filters.tags) {
    const tagSet = new Set(filters.tags.map((t) => t.toLowerCase()));
    filtered = filtered.filter((p) => (p.tags || []).some((t) => tagSet.has(String(t).toLowerCase())));
  }
  if (filters.urls) {
    const urlSet = new Set(filters.urls);
    filtered = filtered.filter((p) => urlSet.has(p.url));
  }
  if (filters?.limit) {
    filtered = filtered.slice(0, filters.limit);
  }
  if (hardLimit) {
    filtered = filtered.slice(0, hardLimit);
  }
  return filtered;
}

function logProgress(msg) {
  process.stderr.write(`PROGRESS: ${msg}\n`);
}

function logError(msg) {
  process.stderr.write(`${msg}\n`);
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function processHtml(html, post, opts = {}) {
  const dom = new JSDOM(html, { url: post.url });
  const reader = new Readability(dom.window.document);
  const parsed = reader.parse() || {};
  const title = parsed.title || post.title || '(untitled)';
  const contentHtml = parsed.content || html;

  const contentDom = new JSDOM(contentHtml, { url: post.url });
  const doc = contentDom.window.document;
  const images = collectImages(doc, post.url);
  const mediaFiles = opts.noMedia ? [] : await downloadImages(images, post.url);
  if (!opts.noMedia) {
    rewriteImageSources(doc, mediaFiles);
  }

  const turndown = new TurndownService({ codeBlockStyle: 'fenced' });
  const markdown = turndown.turndown(doc.body.innerHTML);
  if (!markdown.trim() && !mediaFiles.length && !hasEmbeddedMedia(doc.body)) {
    throw new Error('Empty article content');
  }

  const metadata = {
    url: post.url,
    title,
    date: post.date || parsed?.publishedTime || null,
    author: post.author || parsed?.byline || null,
    tags: post.tags || [],
    excerpt: post.excerpt || parsed?.excerpt || null,
    contentLength: parsed?.length || markdown.length
  };

  return { markdown, metadata, mediaFiles, html: doc.body.innerHTML };
}

function hasEmbeddedMedia(body) {
  if (body.querySelector('svg > *')) return true;
  for (const el of body.querySelectorAll('video, audio, video source, audio source, iframe, embed, object')) {
    if (el.getAttribute(el.localName === 'object' ? 'data' : 'src')?.trim()) return true;
    if (el.localName === 'iframe' && el.getAttribute('srcdoc')?.trim()) return true;
  }
  return false;
}

function collectImages(doc, baseUrl) {
  const imgs = Array.from(doc.querySelectorAll('img'));
  const urls = [];
  for (const img of imgs) {
    const attrs = ['data-src', 'data-lazy-src', 'src'];
    let candidate = null;
    for (const key of attrs) {
      const val = img.getAttribute(key);
      if (val && val.trim()) {
        candidate = val.trim();
        break;
      }
    }
    if (!candidate) {
      const srcset = img.getAttribute('srcset');
      if (srcset) {
        candidate = srcset.split(',')[0]?.trim().split(' ')[0];
      }
    }
    if (!candidate) continue;
    try {
      urls.push(validateUrl(candidate, baseUrl));
    } catch {
    }
  }
  return Array.from(new Set(urls));
}

async function downloadImages(imageUrls, pageUrl) {
  const media = [];
  for (const [index, url] of imageUrls.entries()) {
    try {
      const resp = await fetchResource(url, { binary: true, referer: pageUrl });
      const contentType = resp.headers['content-type'];
      const extFromMime = mimeExtension(contentType || '') || '';
      const urlPathExt = (() => {
        try {
          return path.extname(new URL(url).pathname);
        } catch {
          return '';
        }
      })();
      const extension = extFromMime ? `.${extFromMime}` : urlPathExt || '.bin';
      const fileName = `image-${String(index + 1).padStart(3, '0')}${extension}`;
      media.push({ url, buffer: Buffer.from(resp.data), fileName });
    } catch (err) {
      logError(`Image download failed ${url}: ${err.message}`);
    }
  }
  return media;
}

function rewriteImageSources(doc, mediaFiles) {
  if (!mediaFiles.length) return;
  const map = new Map(mediaFiles.map((m) => [m.url, m.fileName]));
  const imgs = Array.from(doc.querySelectorAll('img'));
  for (const img of imgs) {
    const attrs = ['data-src', 'data-lazy-src', 'src'];
    let candidate = null;
    for (const key of attrs) {
      const val = img.getAttribute(key);
      if (val && val.trim()) {
        candidate = val.trim();
        break;
      }
    }
    if (!candidate) {
      const srcset = img.getAttribute('srcset');
      if (srcset) {
        candidate = srcset.split(',')[0]?.trim().split(' ')[0];
      }
    }
    if (!candidate) continue;
    const resolved = safeResolve(candidate, doc.URL);
    const fileName = map.get(resolved);
    if (fileName) {
      img.setAttribute('src', `media/${fileName}`);
      img.removeAttribute('srcset');
      img.removeAttribute('data-src');
      img.removeAttribute('data-lazy-src');
    }
  }
}

function safeResolve(candidate, baseUrl) {
  try {
    return new URL(candidate, baseUrl).toString();
  } catch {
    return candidate;
  }
}

function validDateBound(value) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return false;
  const iso = /^(?:[+-]\d{6}|\d{4})-\d{2}-(\d{2})/.exec(value.trim());
  return !iso || new Date(iso[0] + 'T00:00:00Z').getUTCDate() === Number(iso[1]);
}

function validateFilters(filters) {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) {
    throw new Error('--filters requires a JSON object');
  }
  for (const key of Object.keys(filters)) {
    if (!['tags', 'urls', 'limit', 'dateRange'].includes(key)) throw new Error(`Unknown filter: ${key}`);
  }
  for (const key of ['tags', 'urls']) {
    const values = filters[key];
    if (values !== undefined && (!Array.isArray(values) || values.some(v => typeof v !== 'string'))) {
      throw new Error(`Filter ${key} requires an array of strings`);
    }
  }
  const { limit, dateRange } = filters;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new Error('Invalid filter limit');
  }
  if (dateRange !== undefined) {
    if (!dateRange || typeof dateRange !== 'object' || Array.isArray(dateRange)) {
      throw new Error('Invalid dateRange filter');
    }
    for (const [key, value] of Object.entries(dateRange)) {
      if (!['start', 'end'].includes(key) || !validDateBound(value)) {
        throw new Error(`Invalid dateRange.${key}`);
      }
    }
  }
}

function parseCount(flag, value) {
  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count)) {
    throw new Error(`Invalid integer for ${flag}`);
  }
  if (flag === '--delay' && count > 2_147_483_647) throw new Error('--delay exceeds the timer limit');
  return count;
}

function parseArgs(argv) {
  const [, , url, ...rest] = argv;
  const opts = {
    delay: DEFAULT_DELAY,
    limit: DEFAULT_LIMIT,
    format: 'markdown',
    output: 'output',
    noMedia: false,
    filters: {}
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    switch (arg) {
      case '--delay':
        opts.delay = parseCount(arg, rest[++i]) || DEFAULT_DELAY;
        break;
      case '--limit':
        opts.limit = parseCount(arg, rest[++i]) || DEFAULT_LIMIT;
        break;
      case '--format':
      case '--output': {
        const value = rest[++i];
        if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
        opts[arg.slice(2)] = value;
        break;
      }
      case '--allow-private-network':
        opts.allowPrivateNetwork = true;
        break;
      case '--no-media':
        opts.noMedia = true;
        break;
      case '--filters':
        try {
          opts.filters = JSON.parse(rest[++i]);
        } catch {
          throw new Error('Invalid JSON for --filters');
        }
        validateFilters(opts.filters);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { url, options: opts };
}

async function main() {
  try {
    const { url, options } = parseArgs(process.argv);
    if (!url) {
      console.error('ERROR: URL is required');
      process.exit(1);
    }
    const result = await download(url, options);
    process.stdout.write(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && process.argv[1].endsWith('download-engine.js')) {
  main();
}
