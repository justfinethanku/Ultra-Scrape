import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { lockArchive } from '../scripts/archive-lock.js';

test('recovery preserves the owner on EPERM and reclaims the same lock on ESRCH', async t => {
  const domain = await fs.mkdtemp(path.join(os.tmpdir(), 'ultrascrape-lock-'));
  t.after(() => fs.rm(domain, { recursive: true, force: true }));
  const lock = path.join(domain, '.index.lock');
  const pid = 424242;
  const name = `.lock-${pid}-abc123`;
  const marker = path.join(lock, name);
  const host = 'writer.invalid';
  await fs.mkdir(lock);
  await fs.writeFile(marker, host);
  const before = await fs.stat(marker, { bigint: true });

  t.mock.method(os, 'hostname', () => host);
  let code = 'EPERM';
  const probe = t.mock.method(process, 'kill', () => {
    throw Object.assign(new Error(code), { code });
  });
  const recover = () => lockArchive(domain, { recovering: true });

  await assert.rejects(recover(), /Archive busy/);
  assert.deepEqual(probe.mock.calls.map(call => call.arguments), [[pid, 0]]);
  assert.deepEqual(await fs.readdir(domain), ['.index.lock']);
  assert.deepEqual(await fs.readdir(lock), [name]);
  assert.equal(await fs.readFile(marker, 'utf8'), host);
  const after = await fs.stat(marker, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.ctimeNs, before.ctimeNs);

  code = 'ESRCH';
  const acquired = await recover();
  try {
    assert.deepEqual(probe.mock.calls.map(call => call.arguments), [[pid, 0], [pid, 0]]);
    assert.equal(acquired.reclaimed, true);
    const entries = await fs.readdir(lock);
    assert.equal(entries.length, 1);
    assert.notEqual(entries[0], name);
    assert.equal(await fs.readFile(path.join(lock, entries[0]), 'utf8'), host);
  } finally {
    await acquired.release();
  }
  assert.deepEqual(await fs.readdir(domain), []);
});

test('recovery yields to a writer that acquires the lock just after dead marker removal', async t => {
  const domain = await fs.mkdtemp(path.join(os.tmpdir(), 'ultrascrape-lock-'));
  t.after(() => fs.rm(domain, { recursive: true, force: true }));
  const lock = path.join(domain, '.index.lock');
  const pid = 9000001;
  const dead = path.join(lock, `.lock-${pid}-abc123`);
  const host = 'writer.invalid';
  await fs.mkdir(lock);
  await fs.writeFile(dead, host);
  t.mock.method(os, 'hostname', () => host);
  const probe = t.mock.method(process, 'kill', target => {
    if (target === pid) throw Object.assign(new Error('dead'), { code: 'ESRCH' });
    return true;
  });

  const identity = async file => {
    const { ino, ctimeNs } = await fs.stat(file, { bigint: true });
    return { ino, ctimeNs };
  };
  const { unlink } = fs;
  let winner, name, directory, marker;
  t.mock.method(fs, 'unlink', async file => {
    assert.equal(file, dead);
    await unlink(file);
    winner = await lockArchive(domain);
    [name] = await fs.readdir(lock);
    directory = await identity(lock);
    marker = await identity(path.join(lock, name));
  }, { times: 1 });

  await assert.rejects(lockArchive(domain, { recovering: true }), /Archive busy/);
  assert.ok(winner);
  assert.deepEqual(probe.mock.calls.map(call => call.arguments), [[pid, 0]]);
  assert.deepEqual(await fs.readdir(domain), ['.index.lock']);
  assert.deepEqual(await fs.readdir(lock), [name]);
  assert.deepEqual(await identity(lock), directory);
  assert.deepEqual(await identity(path.join(lock, name)), marker);
  assert.equal(await fs.readFile(path.join(lock, name), 'utf8'), host);
  await winner.release();
  assert.deepEqual(await fs.readdir(domain), []);
});
