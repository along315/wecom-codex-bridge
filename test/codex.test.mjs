import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, chmod, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCodex, resolveCodex, inspectCodex } from '../src/codex.mjs';

const fixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
async function setup(t, mode = 'success') {
  const root = await mkdtemp(path.join(tmpdir(), 'bridge-runner-test-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return {root, spec: {
    command: process.execPath, commandArgs: [fixture], cwd: root,
    prompt: 'hello', taskDir: root, timeoutMs: 3000,
    env: {...process.env, FAKE_CODEX_MODE: mode, FAKE_RECORD: path.join(root, 'record.json')},
  }};
}
async function record(root) { return JSON.parse(await readFile(path.join(root, 'record.json'), 'utf8')); }
async function waitFor(check) {
  const until = Date.now() + 2000;
  while (Date.now() < until) {
    try { if (await check()) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('child fixture did not become ready');
}

test('stdin preserves hostile prompt literally and final answer uses output file', async t => {
  const {root, spec} = await setup(t);
  spec.prompt = '你好\n$(touch injected) `touch injected2`; " --dangerously-bypass-approvals-and-sandbox\n';
  const threads = [];
  const result = await runCodex({...spec, onThread: id => threads.push(id)});
  assert.deepEqual(result, {threadId: 'thread-from-event', answer: '最终回答 🐈\n'});
  const seen = await record(root);
  assert.equal(seen.prompt, spec.prompt);
  assert.deepEqual(threads, ['thread-from-event']);
  assert.equal(seen.cwd, await realpath(root));
  assert.equal(seen.outputDirMode, 0o700);
  assert.equal(path.isAbsolute(seen.output), true);
  assert.deepEqual(await readdir(root), ['record.json']);
  assert.deepEqual(seen.args.slice(0, 7), ['exec', '--sandbox', 'read-only', '--json', '--config', 'approval_policy="never"', '--output-last-message']);
  assert.equal(seen.args.at(-1), '-');
});

test('resume places parent flags before resume and thread id remains a single argv value', async t => {
  const {root, spec} = await setup(t);
  const result = await runCodex({...spec, threadId: 'thread with spaces;$(bad)'});
  const seen = await record(root);
  assert.deepEqual(seen.args.slice(-3), ['resume', 'thread with spaces;$(bad)', '-']);
  assert.ok(seen.args.indexOf('--sandbox') < seen.args.indexOf('resume'));
  assert.ok(seen.args.indexOf('--output-last-message') < seen.args.indexOf('resume'));
  assert.equal(result.threadId, 'thread-from-event');
});

test('child environment strips bot credentials and inherits Codex and MCP settings', async t => {
  const {root, spec} = await setup(t);
  Object.assign(spec.env, {WECOM_BOT_ID: 'bot', WECOM_BOT_SECRET: 'secret', WECOM_SECRET: 'secret', BOT_SECRET: 'secret', CODEX_HOME: '/existing/codex', MCP_DATABASE_TOKEN: 'existing-tool-token'});
  await runCodex(spec);
  assert.deepEqual((await record(root)).env, {CODEX_HOME: '/existing/codex', MCP_DATABASE_TOKEN: 'existing-tool-token'});
});

test('awaits asynchronous session persistence and rejects delayed persistence failure', async t => {
  const {spec} = await setup(t);
  let persisted = false;
  await runCodex({...spec, onThread: async id => {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(id, 'thread-from-event');
    persisted = true;
  }});
  assert.equal(persisted, true);
  await assert.rejects(runCodex({...spec, onThread: async () => {
    await new Promise(resolve => setTimeout(resolve, 100));
    throw new Error('private persistence details');
  }}), error => {
    assert.doesNotMatch(error.message, /private persistence details/);
    return true;
  });
});

test('flushes asynchronous session persistence even when the child fails', async t => {
  const {spec} = await setup(t, 'nonzero');
  let persisted = false;
  await assert.rejects(runCodex({...spec, onThread: async () => {
    await new Promise(resolve => setTimeout(resolve, 120));
    persisted = true;
  }}));
  assert.equal(persisted, true);
});

for (const mode of ['nonzero', 'failed', 'empty', 'missing', 'no-completion', 'overflow', 'null-event', 'invalid-json']) {
  test(`rejects ${mode} rather than reporting success or private child diagnostics`, async t => {
    const {root, spec} = await setup(t, mode);
    await assert.rejects(runCodex(spec), error => {
      assert.doesNotMatch(error.message, /private-secret|sensitive credential/);
      return true;
    });
    assert.deepEqual(await readdir(root), ['record.json']);
  });
}

test('large stderr is bounded without disclosing it or blocking a valid result', async t => {
  const {spec} = await setup(t, 'stderr');
  assert.equal((await runCodex(spec)).answer, '最终回答 🐈\n');
});

test('startup error is sanitized and private output directory is removed', async t => {
  const {root, spec} = await setup(t);
  await assert.rejects(runCodex({...spec, command: path.join(root, 'missing-secret-cli')}), error => {
    assert.doesNotMatch(error.message, /missing-secret-cli|ENOENT/);
    return true;
  });
  assert.deepEqual(await readdir(root), []);
});

test('timeout terminates a process that ignores SIGTERM', async t => {
  const {spec} = await setup(t, 'hang');
  const start = Date.now();
  await assert.rejects(runCodex({...spec, timeoutMs: 150}), /timed out|超时/i);
  assert.ok(Date.now() - start < 2000);
});

test('pre-aborted signal never starts a child', async t => {
  const {root, spec} = await setup(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runCodex({...spec, signal: controller.signal}), /cancel|取消/i);
  assert.deepEqual(await readdir(root), []);
});

test('cancellation kills descendants in the same process group', {skip: process.platform === 'win32'}, async t => {
  const {root, spec} = await setup(t, 'descendant');
  const heartbeat = path.join(root, 'heartbeat');
  spec.env.FAKE_HEARTBEAT = heartbeat;
  const controller = new AbortController();
  const execution = runCodex({...spec, signal: controller.signal});
  const rejected = assert.rejects(execution, /cancel|取消/i);
  await waitFor(async () => (await readFile(heartbeat, 'utf8')).length > 1);
  controller.abort();
  await rejected;
  const after = await readFile(heartbeat, 'utf8');
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(await readFile(heartbeat, 'utf8'), after);
});

test('resolveCodex finds PATH executable and Node wrappers without shell expansion', async t => {
  const {root} = await setup(t);
  const executable = path.join(root, 'codex');
  await writeFile(executable, '#!/bin/sh\nexit 0\n');
  await chmod(executable, 0o700);
  assert.deepEqual(resolveCodex(undefined, {PATH: root}), {command: executable, commandArgs: []});
  assert.deepEqual(resolveCodex(fixture), {command: process.execPath, commandArgs: [fixture]});
  assert.throws(() => resolveCodex('definitely-missing-codex', {PATH: root}), /Codex|codex/);
});

test('inspectCodex checks version without issuing a model request', async t => {
  const {root} = await setup(t);
  const inspected = await inspectCodex({command: process.execPath, commandArgs: [fixture], cwd: root});
  assert.match(inspected.version, /codex-cli 0\.99\.0/);
  assert.deepEqual(await readdir(root), []);
});
