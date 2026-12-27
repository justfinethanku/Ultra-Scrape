import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function persist(post, payload, outputDir, format) {
  const base = path.resolve(outputDir);
  const domain = new URL(post.url).hostname.replace(/[^a-z0-9.-]/gi, '-');
  // Feed metadata is untrusted: never interpolate raw dates into a path.
  const date = typeof post.date === 'string' && post.date.trim() ? new Date(post.date) : null;
  const datePart = date && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : 'undated';
  const slug = slugify(post.title || 'untitled');
  const domainDir = path.join(base, domain);
  await fs.mkdir(domainDir, { recursive: true });
  const manifestPath = path.join(domainDir, 'index.json');
  const pending = path.join(domainDir, '.index.json.tmp');
  let dir = await fs.mkdtemp(path.join(domainDir, '.article-'));
  let reserved = false;
  try {
    const metadata = await stageArticle(dir, post, payload);
    await reserveManifest(pending);
    reserved = true;
    const manifest = await readManifest(manifestPath);
    const target = await articlePath(domainDir, `${datePart}-${slug}`, manifest.items);
    metadata.output_dir = target;
    await fs.writeFile(path.join(dir, 'metadata.json'), JSON.stringify(metadata, null, 2), 'utf8');
    manifest.items.push({
      url: metadata.url,
      path: target,
      title: metadata.title,
      date: metadata.date,
      saved_at: metadata.saved_at,
      format
    });
    await fs.writeFile(pending, JSON.stringify(manifest, null, 2));
    await fs.rename(dir, target);
    dir = target;
    await fs.rename(pending, manifestPath);
    return dir;
  } catch (err) {
    if (reserved) await fs.rm(pending, { force: true });
    await fs.rm(dir, { recursive: true, force: true });
    throw err;
  }
}

async function articlePath(domainDir, name, items) {
  const recorded = new Set(items.map(item => item.path));
  const existing = new Set(await fs.readdir(domainDir));
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name}-${n}`;
    const dir = path.join(domainDir, candidate);
    if (!recorded.has(dir) && !existing.has(candidate)) return dir;
  }
}

async function stageArticle(dir, post, payload) {
  await fs.mkdir(path.join(dir, 'media'));
  for (const file of payload.mediaFiles || []) {
    const filePath = path.join(dir, 'media', file.fileName);
    await fs.writeFile(filePath, file.buffer);
  }

  const metadata = {
    ...payload.metadata,
    url: post.url,
    saved_at: new Date().toISOString()
  };
  const frontmatter = renderFrontmatter(metadata);
  const content = `${frontmatter}\n\n${payload.markdown}\n`;
  await fs.writeFile(path.join(dir, 'index.md'), content, 'utf8');
  await fs.writeFile(path.join(dir, 'original.html'), payload.html || '', 'utf8');

  return metadata;
}

function slugify(str) {
  return (str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'item';
}

function renderFrontmatter(meta) {
  const lines = ['---'];
  lines.push(`title: ${yamlEscape(meta.title || '')}`);
  if (meta.url) lines.push(`source_url: ${yamlEscape(meta.url)}`);
  if (meta.date) lines.push(`published: ${yamlEscape(meta.date)}`);
  if (meta.author) lines.push(`author: ${yamlEscape(meta.author)}`);
  lines.push(`tags:${(meta.tags || []).map((t) => `\n  - ${yamlEscape(t)}`).join('') || ' []'}`);
  lines.push('---');
  return lines.join('\n');
}

function yamlEscape(value) {
  return JSON.stringify(String(value ?? ''));
}

async function reserveManifest(pending) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.writeFile(pending, '', { flag: 'wx' });
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (attempt >= 100) throw new Error(`Archive busy or interrupted. Check ${pending}`);
      await delay(20);
    }
  }
}

async function readManifest(manifestPath) {
  let current;
  try {
    current = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return { items: [] };
    throw new Error(`Cannot read archive manifest ${manifestPath}: ${err.message}`, { cause: err });
  }
  if (!Array.isArray(current?.items)) throw new Error(`Invalid archive manifest: ${manifestPath}`);
  return current;
}
