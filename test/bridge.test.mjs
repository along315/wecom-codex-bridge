import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StateStore } from '../src/state.mjs';
import { Bridge } from '../src/bridge.mjs';

function frame(text, id = 'm1', user = 'alice', type = 'single') {
  return { cmd: 'aibot_msg_callback', headers: { req_id: `r-${id}` }, body: {
    msgid: id, aibotid: 'test-bot', chattype: type,
    from: { userid: user }, msgtype: 'text', text: { content: text }
  }};
}
async function fixture(t, runner = async () => ({ threadId: 'thread-1', answer: '订单状态为待处理。' })) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wecom-bridge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await StateStore.open(path.join(dir, 'state.json'));
  const replies = [], files = [];
  const client = {
    async replyStream(f, id, text, finish) { replies.push({ user: f.body.from.userid, id, text, finish }); },
    async uploadMedia(buffer, options) { files.push({ buffer, options }); return { media_id: 'media-1' }; },
    async sendMediaMessage(to, type, id) { files.at(-1).delivery = { to, type, id }; }
  };
  const config = { botId: 'test-bot', secret: 'test-secret-never-disclose', projectDir: dir,
    taskDir: path.join(dir, 'tasks'), timeoutMs: 3000, maxPending: 10 };
  const bridge = new Bridge({ client, config, store, runner, pairingCode: 'local-code' });
  return { dir, store, replies, files, client, config, bridge };
}

test('only a correct private pairing code grants execution to its bound owner', async t => {
  let executions = 0;
  const f = await fixture(t, async () => { executions++; return { threadId: 't1', answer: 'ok' }; });
  await f.bridge.handle(frame('直接执行', 'm0', 'mallory'));
  await f.bridge.handle(frame('/bind wrong', 'm1', 'mallory'));
  await f.bridge.handle(frame('/bind local-code', 'm2', 'mallory', 'group'));
  assert.equal(f.store.data.ownerUserId, null);
  await f.bridge.handle(frame('/bind local-code', 'm3'));
  assert.equal(f.store.data.ownerUserId, 'alice');
  await f.bridge.handle(frame('查询订单', 'm4', 'mallory'));
  await f.bridge.handle(frame('查询订单', 'm5'));
  assert.equal(executions, 1);
});

test('expired pairing cannot bind a sender', async t => {
  const f = await fixture(t);
  const b = new Bridge({ ...f, config: f.config, pairingCode: 'old', pairingExpiresAt: Date.now() - 1 });
  await b.handle(frame('/bind old'));
  assert.equal(f.store.data.ownerUserId, null);
});

test('duplicate deliveries run once, explicit session resumes, and reset clears it', async t => {
  const requests = [];
  const f = await fixture(t, async args => {
    requests.push(args); await args.onThread('thread-1');
    return { threadId: 'thread-1', answer: '检查完成' };
  });
  await f.store.update(s => { s.ownerUserId = 'alice'; });
  await Promise.all([f.bridge.handle(frame('查询订单')), f.bridge.handle(frame('查询订单'))]);
  assert.equal(requests.length, 1);
  await f.bridge.handle(frame('继续检查', 'm2'));
  assert.equal(requests[1].threadId, 'thread-1');
  assert.equal(requests[0].prompt, '查询订单');
  await f.bridge.handle(frame('/new', 'm3'));
  await f.bridge.handle(frame('新问题', 'm4'));
  assert.equal(requests[2].threadId, undefined);
  const persisted = await StateStore.open(f.store.file);
  const restarted = new Bridge({ client: f.client, config: f.config, store: persisted,
    runner: async () => { throw new Error('must not execute duplicate'); } });
  await restarted.handle(frame('查询订单'));
  assert.equal(requests.length, 3);
});

test('a long Unicode answer is uploaded completely and stream respects byte limit', async t => {
  const answer = '订单🙂'.repeat(5000);
  const f = await fixture(t, async () => ({ threadId: 't1', answer }));
  await f.store.update(s => { s.ownerUserId = 'alice'; });
  await f.bridge.handle(frame('查询明细'));
  assert.equal(f.files[0].buffer.toString('utf8'), answer);
  assert.deepEqual(f.files[0].delivery, { to: 'alice', type: 'file', id: 'media-1' });
  assert.ok(f.replies.every(r => Buffer.byteLength(r.text) <= 20480));
});

test('failed turn sends a failure, redacts secrets, and does not rerun on retry', async t => {
  let count = 0;
  const f = await fixture(t, async () => { count++; throw new Error('test-secret-never-disclose: private diagnostic'); });
  await f.store.update(s => { s.ownerUserId = 'alice'; });
  await f.bridge.handle(frame('查询'));
  await f.bridge.handle(frame('查询'));
  assert.equal(count, 1);
  assert.ok(f.replies.at(-1).text.includes('失败'));
  assert.ok(!JSON.stringify(f.replies).includes(f.config.secret));
  assert.equal(f.store.data.messages['test-bot:m1'].status, 'failed');
});

test('cancel command interrupts running work rather than joining its queue', async t => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, ({ signal }) => new Promise((resolve, reject) => {
    started(); signal.addEventListener('abort', () => reject(new Error('任务已取消')), { once: true });
  }));
  await f.store.update(s => { s.ownerUserId = 'alice'; });
  const running = f.bridge.handle(frame('长任务'));
  await ready;
  await f.bridge.handle(frame('/cancel', 'm2'));
  await running;
  assert.ok(f.replies.some(r => /取消/.test(r.text)));
  assert.equal(f.store.data.messages['test-bot:m1'].status, 'failed');
});

test('delivery failure preserves the answer without rerunning Codex', async t => {
  let count = 0;
  const f = await fixture(t, async () => { count++; return { threadId: 't1', answer: '已保存的结果' }; });
  await f.store.update(s => { s.ownerUserId = 'alice'; });
  f.client.replyStream = async (frame, id, text, finish) => { if (finish) throw new Error('offline'); };
  await f.bridge.handle(frame('查询'));
  const record = f.store.data.messages['test-bot:m1'];
  assert.equal(record.status, 'delivery_failed');
  assert.equal(await readFile(record.answerFile, 'utf8'), '已保存的结果');
  await f.bridge.handle(frame('查询'));
  assert.equal(count, 1);
});

test('cancel can stop a task while its initial WeCom acknowledgement is pending', async t => {
  let count = 0, initialSeen, releaseInitial;
  const seen = new Promise(resolve => { initialSeen = resolve; });
  const blocked = new Promise(resolve => { releaseInitial = resolve; });
  const f = await fixture(t, async () => { count++; return {threadId:'t1', answer:'should not run'}; });
  await f.store.update(s => { s.ownerUserId = 'alice'; });
  const originalReply = f.client.replyStream;
  f.client.replyStream = async (...args) => {
    if (args[3] === false) { initialSeen(); await blocked; }
    return originalReply(...args);
  };
  const running = f.bridge.handle(frame('开始任务'));
  await seen;
  await f.bridge.handle(frame('/cancel', 'cancel-while-ack-pending'));
  releaseInitial();
  await running;
  assert.equal(count, 0);
  assert.equal(f.store.data.messages['test-bot:m1'].status, 'failed');
});
