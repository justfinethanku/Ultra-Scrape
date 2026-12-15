import { XMLParser } from 'fast-xml-parser';
import { parse as parseHtml } from 'parse5';
import { URL } from 'url';
import { fetchResource, validateUrl } from './http.js';

const DEFAULT_LIMIT = 50;

export async function discover(targetUrl, options = {}) {
  const url = validateUrl(targetUrl);
  const limit = options.limit || DEFAULT_LIMIT;
  const html = await fetchText(url, { allowPrivateNetwork: options.allowPrivateNetwork });

  if (looksLikeFeed(html)) {
    const feed = parseFeed(html, url);
    return buildDiscovery(feed, { source: 'direct-feed', limit });
  }

  const doc = parseHtmlDocument(html || '');
  const feedLink = findFeedLink(doc, url);
  if (feedLink) {
    try {
      const feedHtml = await fetchText(feedLink);
      if (looksLikeFeed(feedHtml)) {
        const feed = parseFeed(feedHtml, feedLink);
        return buildDiscovery(feed, { source: 'linked-feed', limit });
      }
    } catch {
    }
  }

  const meta = extractPageMetadata(doc, url);
  return {
    summary: {
      domain: new URL(url).hostname,
      platform: 'generic',
      totalPosts: 1,
      dateRange: { earliest: meta.date || null, latest: meta.date || null },
      discoveryMethod: 'single-page'
    },
    breakdown: {},
    posts: [meta]
  };
}

async function fetchText(url, options) {
  const resp = await fetchResource(url, options);
  return resp.data;
}

function looksLikeFeed(body) {
  const snippet = (body || '').slice(0, 1000).toLowerCase();
  return snippet.includes('<rss') || snippet.includes('<feed') || snippet.includes('<rdf');
}

function parseFeed(xml, baseUrl) {
  const parser = new XMLParser({ ignoreAttributes: false });
  const parsed = parser.parse(xml);
  if (parsed?.rss?.channel?.item) {
    return normalizeRss(parsed.rss.channel.item, baseUrl);
  }
  if (parsed?.feed?.entry) {
    return normalizeAtom(parsed.feed.entry, baseUrl);
  }
  return [];
}

function normalizeRss(items, baseUrl) {
  const list = Array.isArray(items) ? items : [items];
  return list.map((item) => {
    const link = item.link?.['#text'] || item.link || '';
    return {
      url: resolveUrl(link, baseUrl),
      title: safeString(item.title) || '(untitled)',
      date: item.pubDate || item['dc:date'] || null,
      tags: normalizeTags(item.category),
      author: item.author || item['dc:creator'] || null,
      excerpt: item.description ? truncate(item.description) : null
    };
  });
}

function normalizeAtom(entries, baseUrl) {
  const list = Array.isArray(entries) ? entries : [entries];
  return list.map((entry) => {
    const links = Array.isArray(entry.link) ? entry.link : [entry.link];
    // RFC 4287 defines an omitted Atom link rel as "alternate"; ignore self/enclosure XML or media links.
    const link = links.find((candidate) => {
      if (!candidate?.['@_href']) return false;
      const relation = candidate['@_rel'] || 'alternate';
      const type = (candidate['@_type'] || '').split(';')[0].trim().toLowerCase();
      return relation === 'alternate' && (!type || type === 'text/html' || type === 'application/xhtml+xml');
    });
    return {
      url: link ? resolveUrl(link['@_href'], baseUrl) : null,
      title: safeString(entry.title) || '(untitled)',
      date: entry.updated || entry.published || null,
      tags: normalizeTags(entry.category),
      author: entry.author?.name || null,
      excerpt: entry.summary ? truncate(entry.summary) : null
    };
  });
}

function normalizeTags(value) {
  if (!value) return [];
  const values = Array.isArray(value) ? value : [value];
  return values.map((v) => safeString(typeof v === 'object' ? v?.['@_term'] ?? v?.['#text'] : v)).filter(Boolean);
}

function findFeedLink(doc, baseUrl) {
  return doc.feedHref ? resolveUrl(doc.feedHref, baseUrl) : null;
}

function extractPageMetadata(doc, url) {
  const title = doc.ogTitle || doc.titleText || '(untitled)';
  const date = doc.publishedTime || doc.timeDatetime || null;
  const excerpt = doc.metaDescription || doc.ogDescription || null;
  return { url, title: safeString(title), date, tags: doc.tags, excerpt, author: null };
}

function parseHtmlDocument(html) {
  const root = parseHtml(html);
  let feedHref;
  let seenFeedLink = false;
  let ogTitle;
  let seenOgTitle = false;
  let titleText = '';
  let publishedTime;
  let seenPublishedTime = false;
  let timeDatetime;
  let seenTime = false;
  let metaDescription;
  let seenMetaDescription = false;
  let ogDescription;
  let seenOgDescription = false;
  const tags = [];

  const stack = [...(root.childNodes || [])].reverse();
  while (stack.length) {
    const node = stack.pop();
    const tag = node.tagName;
    if (tag === 'link' && !seenFeedLink) {
      const type = getAttr(node, 'type')?.toLowerCase();
      if (type === 'application/rss+xml' || type === 'application/atom+xml') {
        seenFeedLink = true;
        feedHref = getAttr(node, 'href');
      }
    } else if (tag === 'meta') {
      const property = getAttr(node, 'property');
      const name = getAttr(node, 'name');
      if (property === 'og:title' && !seenOgTitle) {
        seenOgTitle = true;
        ogTitle = getAttr(node, 'content');
      }
      if (property === 'article:published_time' && !seenPublishedTime) {
        seenPublishedTime = true;
        publishedTime = getAttr(node, 'content');
      }
      if (property === 'article:tag') {
        const content = getAttr(node, 'content');
        if (content) tags.push(content);
      }
      if (name === 'description' && !seenMetaDescription) {
        seenMetaDescription = true;
        metaDescription = getAttr(node, 'content');
      }
      if (property === 'og:description' && !seenOgDescription) {
        seenOgDescription = true;
        ogDescription = getAttr(node, 'content');
      }
    } else if (tag === 'title') {
      titleText += textContent(node);
    } else if (tag === 'time' && !seenTime) {
      seenTime = true;
      timeDatetime = getAttr(node, 'datetime');
    }

    if (node.childNodes?.length) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) {
        stack.push(node.childNodes[i]);
      }
    }
  }

  return { feedHref, ogTitle, titleText, publishedTime, timeDatetime, tags, metaDescription, ogDescription };
}

function getAttr(node, name) {
  const attr = node.attrs?.find((a) => a.name === name);
  return attr ? attr.value : undefined;
}

function textContent(node) {
  let out = '';
  const stack = [...(node.childNodes || [])].reverse();
  while (stack.length) {
    const current = stack.pop();
    if (current.nodeName === '#text') {
      out += current.value;
    } else if (current.childNodes?.length) {
      for (let i = current.childNodes.length - 1; i >= 0; i--) {
        stack.push(current.childNodes[i]);
      }
    }
  }
  return out;
}

function resolveUrl(possiblyRelative, baseUrl) {
  try {
    return validateUrl(possiblyRelative, baseUrl);
  } catch {
    return null;
  }
}

function truncate(str, len = 240) {
  if (!str) return null;
  const clean = safeString(str).replace(/\s+/g, ' ').trim();
  return clean.length > len ? `${clean.slice(0, len)}…` : clean;
}

function safeString(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object' && value['#text']) return String(value['#text']).trim();
  return String(value).trim();
}

function buildDiscovery(items, { source, limit }) {
  const limited = items.filter((p) => p.url).slice(0, limit || DEFAULT_LIMIT);
  const dates = limited.map((p) => (p.date ? new Date(p.date) : null)).filter((d) => d && !isNaN(d));
  const earliest = dates.length ? new Date(Math.min(...dates)).toISOString() : null;
  const latest = dates.length ? new Date(Math.max(...dates)).toISOString() : null;
  const byYear = limited.reduce((acc, post) => {
    if (!post.date) return acc;
    const y = new Date(post.date).getFullYear();
    if (!isNaN(y)) acc[y] = (acc[y] || 0) + 1;
    return acc;
  }, {});
  const domain = limited[0]?.url ? new URL(limited[0].url).hostname : null;
  return {
    summary: {
      domain,
      platform: 'generic',
      totalPosts: limited.length,
      dateRange: { earliest, latest },
      discoveryMethod: source
    },
    breakdown: { byYear },
    posts: limited
  };
}

function parseArgs(argv) {
  const [, , url, ...rest] = argv;
  const opts = { limit: DEFAULT_LIMIT };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--allow-private-network') opts.allowPrivateNetwork = true;
    if (arg === '--limit') {
      opts.limit = parseInt(rest[i + 1], 10) || DEFAULT_LIMIT;
      i++;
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
    const result = await discover(url, options);
    process.stdout.write(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && process.argv[1].endsWith('discovery-engine.js')) {
  main();
}
