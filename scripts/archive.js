import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lockArchive } from './archive-lock.js';

export async function persist(post, payload, outputDir, format, { withDetails = false } = {}) {
  const base = path.resolve(outputDir);
  const domain = archiveDomain(post.url);
  // Feed metadata is untrusted: never interpolate raw dates into a path.
  const date = typeof post.date === 'string' && post.date.trim() ? new Date(post.date) : null;
  const datePart = date && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : 'undated';
  const slug = slugify(post.title || 'untitled');
  const domainDir = path.join(base, domain);
  await fs.mkdir(domainDir, { recursive: true });
  const manifestPath = path.join(domainDir, 'index.json');
  const pending = path.join(domainDir, '.index.json.tmp');
  let dir = await fs.mkdtemp(path.join(domainDir, '.article-'));
  let lock;
  let published;
  let saveError;
  let reserved = false;
  try {
    const metadata = await stageArticle(dir, post, payload);
    lock = await lockArchive(domainDir);
    await reserveManifest(pending);
    reserved = true;
    const manifest = await readManifest(manifestPath);
    const target = await articlePath(domainDir, `${datePart}-${slug}`, manifest.items);
    metadata.output_dir = target;
    await fs.writeFile(path.join(dir, 'metadata.json'), JSON.stringify(metadata, null, 2), 'utf8');
    manifest.items.push(manifestEntry(metadata, format));
    await fs.writeFile(pending, JSON.stringify(manifest, null, 2));
    await fs.rename(dir, target);
    dir = target;
    await fs.rename(pending, manifestPath);
    published = { path: dir };
  } catch (err) {
    saveError = err;
    if (reserved) await cleanup(err, () => fs.rm(pending, { force: true }));
    await cleanup(err, () => fs.rm(dir, { recursive: true, force: true }));
    throw err;
  } finally {
    if (lock) await cleanup(published ?? saveError, () => lock.release());
  }
  if (withDetails) return published;
  if (published.cleanupWarning) console.warn(`WARNING: Saved ${dir}. ${published.cleanupWarning}`);
  return dir;
}

async function cleanup(outcome, action) {
  try {
    await action();
  } catch (err) {
    outcome.cleanupWarning = [outcome.cleanupWarning, err.message].filter(Boolean).join(' ');
  }
}

function archiveDomain(url) {
  return new URL(url).hostname.replace(/[^a-z0-9.-]/gi, '-');
}

function manifestEntry({ url, output_dir: path, title, date, saved_at }, format) {
  return { url, path, title, date, saved_at, format };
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

  metadata.file_sizes = {
    markdown: Buffer.byteLength(content),
    html: Buffer.byteLength(payload.html || ''),
    media: Object.fromEntries((payload.mediaFiles || []).map(file => [file.fileName, file.buffer.byteLength]))
  };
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
  try {
    await fs.writeFile(pending, '', { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    throw new Error(`Archive busy or interrupted. Check ${pending}`);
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

export async function recoverArchive(domainDir, { legacyStopped = false } = {}) {
  const domain = path.resolve(domainDir);
  const manifestPath = path.join(domain, 'index.json');
  const pending = path.join(domain, '.index.json.tmp');
  const lock = await lockArchive(domain, { recovering: true });
  let reserved = false;
  let recoveryError;
  try {
    const entries = await fs.readdir(domain, { withFileTypes: true });
    const leftover = entries.find(entry => entry.name === '.index.json.tmp');
    if (leftover && !leftover.isFile()) throw new Error(`Invalid pending file: ${pending}`);
    if (leftover && !lock.reclaimed && !legacyStopped) {
      throw new Error('Archive busy or interrupted. Stop older writers before using --legacy-stopped.');
    }
    if (!leftover) {
      await reserveManifest(pending);
      reserved = true;
    }
    const manifest = await readManifest(manifestPath);
    const recorded = new Set(manifest.items.map(item => item.path));
    const recovered = [];
    const skipped = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^(undated|\d{4}-\d{2}-\d{2}|[+-]\d{6}-\d{2})-/.test(entry.name)) continue;
      const dir = path.join(domain, entry.name);
      if (recorded.has(dir)) continue;
      const metadata = await completeArticle(dir);
      if (!metadata) {
        skipped.push(dir);
        continue;
      }
      manifest.items.push(manifestEntry(metadata, 'markdown'));
      recovered.push(dir);
    }
    if (recovered.length) await publishManifest(manifestPath, manifest);
    reserved = false;
    await fs.unlink(pending);
    return { recovered, skipped };
  } catch (err) {
    recoveryError = err;
    if (reserved) await cleanup(err, () => fs.unlink(pending));
    throw err;
  } finally {
    if (recoveryError) await cleanup(recoveryError, () => lock.release());
    else await lock.release();
  }
}

async function publishManifest(manifestPath, manifest) {
  const temp = `${manifestPath}.${randomUUID()}`;
  const handle = await fs.open(temp, 'wx');
  let closeAttempted = false;
  try {
    await handle.writeFile(JSON.stringify(manifest, null, 2));
    closeAttempted = true;
    await handle.close();
    await fs.rename(temp, manifestPath);
  } catch (err) {
    if (!closeAttempted) await cleanup(err, () => handle.close());
    await cleanup(err, () => fs.rm(temp, { force: true }));
    throw err;
  }
}

async function completeArticle(dir) {
  try {
    const files = await fs.readdir(dir, { withFileTypes: true });
    const hasFile = name => files.some(file => file.name === name && file.isFile());
    if (!['metadata.json', 'index.md', 'original.html'].every(hasFile) ||
        !files.some(file => file.name === 'media' && file.isDirectory())) return;
    const meta = JSON.parse(await fs.readFile(path.join(dir, 'metadata.json'), 'utf8'));
    if (meta?.output_dir !== dir || typeof meta.saved_at !== 'string' || !Number.isFinite(Date.parse(meta.saved_at)) ||
        (meta.tags != null && !Array.isArray(meta.tags)) || typeof meta.url !== 'string' ||
        !URL.canParse(meta.url) || archiveDomain(meta.url) !== path.basename(path.dirname(dir))) return;
    const content = await fs.readFile(path.join(dir, 'index.md'), 'utf8');
    const prefix = `${renderFrontmatter(meta)}\n\n`;
    if (!content.startsWith(prefix) || content.length <= prefix.length || !content.endsWith('\n')) return;
    const sizes = meta.file_sizes;
    if (sizes) {
      if (Buffer.byteLength(content) !== sizes.markdown ||
          (await fs.stat(path.join(dir, 'original.html'))).size !== sizes.html || !sizes.media) return;
      for (const [name, size] of Object.entries(sizes.media)) {
        if (path.basename(name) !== name) return;
        const media = await fs.lstat(path.join(dir, 'media', name));
        if (!media.isFile() || media.size !== size) return;
      }
    }
    return meta;
  } catch (err) {
    if (err instanceof SyntaxError || err.code === 'ENOENT') return;
    throw err;
  }
}
