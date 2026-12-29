import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, stat, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, saveConfig, validateConfig, acquireLock, makeLogger } from '../src/config.mjs';

test('configuration saves credentials privately and rejects invalid settings without echo', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wecom-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'private', 'config.json');
  await saveConfig(file, { botId: 'bot1', secret: 'TEST_SECRET', projectDir: dir, codexPath: 'codex' });
  const loaded = await loadConfig(file);
  assert.equal(loaded.projectDir, dir);
  assert.equal(loaded.secret, 'TEST_SECRET');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.throws(() => validateConfig({ botId:'b', secret:'TEST_SECRET', projectDir:'relative' }), /绝对路径/);
  assert.throws(() => validateConfig({ botId:'b', secret:'TEST_SECRET', projectDir:dir, timeoutMs:-1 }), /timeoutMs/);
});

test('single-instance lock rejects a second process and can be released', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wecom-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bridge.lock');
  const unlock = await acquireLock(file);
  await assert.rejects(acquireLock(file), /已经运行/);
  await unlock();
  const unlock2 = await acquireLock(file);
  await unlock2();
});

test('SDK logging never prints secrets or payload objects', () => {
  const output = [];
  const logger = makeLogger('TEST_SECRET', line => output.push(line));
  logger.info('connected TEST_SECRET', { body:{ secret:'TEST_SECRET' } });
  logger.debug('debug TEST_SECRET');
  logger.error('failed', new Error('TEST_SECRET'));
  assert.ok(output.length > 0);
  assert.ok(!output.join('\n').includes('TEST_SECRET'));
  assert.ok(!output.join('\n').includes('body'));
});
