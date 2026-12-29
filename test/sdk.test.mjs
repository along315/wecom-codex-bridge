import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { WSClient } from '@wecom/aibot-node-sdk';
import { Bridge } from '../src/bridge.mjs';
import { StateStore } from '../src/state.mjs';

test('real SDK authenticates and ACKs Bridge streams over localhost, with pairing and deduplication', { timeout: 8000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'wecom-sdk-local-'));
  let server, client, bridge;
  t.after(async () => {
    bridge?.shutdown();
    client?.disconnect();
    if (server) {
      for (const peer of server.clients) peer.terminate();
      await new Promise(resolve => server.close(resolve));
    }
    await rm(root, { recursive: true, force: true });
  });

  const outgoing = [], waiters = [], sdkErrors = [];
  const nextOutgoing = () => outgoing.length
    ? Promise.resolve(outgoing.shift())
    : new Promise(resolve => waiters.push(resolve));
  let peer;
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('connection', socket => {
    peer = socket;
    socket.on('message', data => {
      const frame = JSON.parse(data.toString());
      const waiting = waiters.shift();
      if (waiting) waiting(frame);
      else outgoing.push(frame);
    });
  });
  await once(server, 'listening');
  assert.equal(server.address().address, '127.0.0.1');
  const config = {
    botId: 'test-only-local-bot', secret: 'test-only-local-secret',
    projectDir: root, taskDir: path.join(root, 'tasks'), timeoutMs: 2000,
  };
  const store = await StateStore.open(path.join(root, 'state.json'));
  const runs = [];
  client = new WSClient({
    botId: config.botId, secret: config.secret,
    wsUrl: `ws://127.0.0.1:${server.address().port}`,
    heartbeatInterval: 60_000, maxReconnectAttempts: 0,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  client.on('error', error => sdkErrors.push(error));
  bridge = new Bridge({ client, config, store, pairingCode: 'local-pair-code', runner: async request => {
    runs.push(request);
    await request.onThread('sdk-test-thread');
    return { threadId: 'sdk-test-thread', answer: '本机模拟查询已完成。' };
  } });

  let authenticated = false;
  const authentication = new Promise(resolve => client.once('authenticated', () => {
    authenticated = true;
    resolve();
  }));
  // Real WeCom ACKs omit cmd: the SDK must correlate using req_id alone.
  const ack = frame => peer.send(JSON.stringify({ headers: { req_id: frame.headers.req_id }, errcode: 0 }));
  client.connect();
  const subscription = await nextOutgoing();
  assert.equal(subscription.cmd, 'aibot_subscribe');
  assert.deepEqual(subscription.body, { bot_id: config.botId, secret: config.secret });
  assert.equal(authenticated, false);
  ack(subscription);
  await authentication;
  assert.equal(authenticated, true);

  const injectText = (text, msgid, reqId = `request-${msgid}`) => {
    const handled = new Promise((resolve, reject) => {
      client.once('message.text', frame => bridge.handle(frame).then(resolve, reject));
    });
    peer.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: reqId }, body: {
      msgid, aibotid: config.botId, chattype: 'single', from: { userid: 'local-test-owner' },
      msgtype: 'text', text: { content: text },
    } }));
    return handled;
  };

  const binding = injectText('/bind local-pair-code', 'binding');
  const bindingReply = await nextOutgoing();
  assert.equal(bindingReply.cmd, 'aibot_respond_msg');
  assert.equal(bindingReply.headers.req_id, 'request-binding');
  assert.equal(bindingReply.body.stream.finish, true);
  assert.match(bindingReply.body.stream.content, /绑定成功/);
  ack(bindingReply);
  await binding;
  assert.equal(store.data.ownerUserId, 'local-test-owner');
  assert.equal(runs.length, 0);

  let questionHandled = false;
  const question = injectText('查询本机测试数据', 'question').then(() => { questionHandled = true; });
  const initial = await nextOutgoing();
  assert.equal(initial.cmd, 'aibot_respond_msg');
  assert.equal(initial.headers.req_id, 'request-question');
  assert.equal(initial.body.msgtype, 'stream');
  assert.equal(initial.body.stream.finish, false);
  assert.equal(runs.length, 0, 'runner waits for initial stream ACK');
  ack(initial);

  const final = await nextOutgoing();
  assert.equal(final.headers.req_id, initial.headers.req_id);
  assert.equal(final.body.stream.id, initial.body.stream.id);
  assert.equal(final.body.stream.finish, true);
  assert.equal(final.body.stream.content, '本机模拟查询已完成。');
  assert.equal(questionHandled, false, 'handle waits for final stream ACK');
  ack(final);
  await question;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].prompt, '查询本机测试数据');
  assert.equal(runs[0].cwd, root);
  assert.equal(store.data.sessions[`dm:local-test-owner:${root}`], 'sdk-test-thread');
  const saved = store.data.messages[`${config.botId}:question`];
  assert.equal(saved.status, 'done');
  assert.equal(await readFile(saved.answerFile, 'utf8'), '本机模拟查询已完成。');

  await injectText('查询本机测试数据', 'question', 'request-duplicate');
  assert.equal(runs.length, 1, 'same msgid must not execute again');
  assert.deepEqual(outgoing, [], 'duplicate must not create a second reply stream');
  assert.deepEqual(sdkErrors, []);
});
