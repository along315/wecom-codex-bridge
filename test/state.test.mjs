import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StateStore } from '../src/state.mjs';
import { SerialQueue } from '../src/queue.mjs';

test('atomic state updates retain both concurrent changes and private permissions', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wecom-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'private', 'state.json');
  const store = await StateStore.open(file);
  await Promise.all([
    store.update(s => { s.ownerUserId = 'owner-1'; }),
    store.update(s => { s.sessions['dm:owner-1:project'] = 'thread-1'; })
  ]);
  const restored = await StateStore.open(file);
  assert.equal(restored.data.ownerUserId, 'owner-1');
  assert.equal(restored.data.sessions['dm:owner-1:project'], 'thread-1');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 1);
});

test('restarting preserves dedup IDs but marks unfinished jobs interrupted', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wecom-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  const store = await StateStore.open(file);
  await store.update(s => { s.messages['bot:m1'] = { status: 'running', receivedAt: 123 }; });
  const restored = await StateStore.open(file);
  assert.equal(restored.data.messages['bot:m1'].status, 'interrupted');
});

test('corrupt state fails closed instead of discarding the owner binding', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wecom-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  await writeFile(file, '{broken');
  await assert.rejects(StateStore.open(file), /状态文件/);
});

test('queue serializes jobs and aborts pending work without executing it', async () => {
  const q = new SerialQueue(3);
  const order = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = q.enqueue('a', async () => { order.push('a'); await gate; return 1; });
  const second = q.enqueue('b', async () => { order.push('b'); return 2; });
  const rejected = assert.rejects(second, /取消/);
  assert.equal(q.cancel('b'), 1);
  release();
  assert.equal(await first, 1);
  await rejected;
  assert.deepEqual(order, ['a']);
  assert.equal(q.snapshot().pending, 0);
});

test('queue cancellation reaches the active task and permits the next task', async () => {
  const q = new SerialQueue(3);
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const first = q.enqueue('a', signal => new Promise((resolve, reject) => {
    entered();
    signal.addEventListener('abort', () => reject(new Error('任务已取消')), { once: true });
  }));
  const rejected = assert.rejects(first, /取消/);
  await ready;
  q.cancel('a');
  const next = q.enqueue('b', async () => 'ok');
  await rejected;
  assert.equal(await next, 'ok');
});
