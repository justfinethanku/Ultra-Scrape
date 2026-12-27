import { recoverArchive } from './archive.js';

const [domain, option, ...extra] = process.argv.slice(2);
try {
  if (!domain || domain.startsWith('-') || (option && option !== '--legacy-stopped') || extra.length) {
    throw new Error('Usage: node scripts/recover-archive.js DOMAIN_DIR [--legacy-stopped]');
  }
  const result = await recoverArchive(domain, { legacyStopped: option === '--legacy-stopped' });
  console.log(JSON.stringify(result, null, 2));
} catch (err) {
  console.error(err.message);
  if (err.cleanupWarning) console.error(`WARNING: ${err.cleanupWarning}`);
  process.exitCode = 1;
}
