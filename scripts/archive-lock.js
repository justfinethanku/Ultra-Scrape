import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function lockArchive(domain, { recovering = false } = {}) {
  const lock = path.join(domain, '.index.lock');
  const candidate = await fs.mkdtemp(path.join(domain, `.lock-${process.pid}-`));
  const marker = path.basename(candidate);
  const busy = new Error(`Archive busy or interrupted. Check ${lock}`);
  let reclaimed = false;
  try {
    await fs.writeFile(path.join(candidate, marker), os.hostname());
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(candidate, lock);
        break;
      } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(err.code)) throw err;
        if (recovering) {
          if (attempt || !(await removeDeadOwner(lock))) throw busy;
          reclaimed = true;
        } else {
          if (attempt >= 100) throw busy;
          await delay(20);
        }
      }
    }
  } catch (err) {
    try {
      await fs.rm(candidate, { recursive: true, force: true });
    } catch (cause) {
      const warning = `Failed to remove archive lock candidate ${candidate} (${errorDetail(cause)})`;
      err.cleanupWarning = [err.cleanupWarning, warning].filter(Boolean).join(' ');
    }
    throw err;
  }
  return {
    reclaimed,
    async release() {
      let released = false;
      try {
        await fs.rename(lock, candidate);
        released = true;
        await fs.rm(candidate, { recursive: true, force: true });
      } catch (cause) {
        const message = released
          ? `Archive lock released but could not remove retired directory ${candidate}`
          : `Failed to release ${lock}. The lock may still be present and block writes`;
        throw Object.assign(new Error(`${message} (${errorDetail(cause)})`, { cause }), { code: cause.code });
      }
    }
  };
}

function errorDetail(cause) {
  return cause.code && !cause.message.startsWith(cause.code)
    ? `${cause.code}: ${cause.message}` : cause.message;
}

async function removeDeadOwner(lock) {
  const entries = await fs.readdir(lock);
  const match = entries.length === 1 && /^\.lock-([1-9]\d*)-[a-zA-Z0-9]+$/.exec(entries[0]);
  if (!match) return false;
  const owner = path.join(lock, entries[0]);
  if (await fs.readFile(owner, 'utf8') !== os.hostname()) return false;
  try {
    process.kill(Number(match[1]), 0);
    return false;
  } catch (err) {
    if (err.code !== 'ESRCH') return false;
  }
  await fs.unlink(owner);
  return true;
}
