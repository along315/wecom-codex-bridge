import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(root, 'src/cli.mjs');
async function local(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bridge-cli-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return {dir, env: {...process.env, WECOM_CODEX_CONFIG: path.join(dir, 'config.json')}};
}

test('CLI help describes local commands without requiring credentials', async t => {
  const {env} = await local(t);
  const {stdout} = await exec(process.execPath, [cli, 'help'], {env});
  assert.match(stdout, /setup/);
  assert.match(stdout, /doctor/);
  assert.match(stdout, /reset-owner/);
});

test('start without config fails clearly before connecting', async t => {
  const {env} = await local(t);
  await assert.rejects(exec(process.execPath, [cli, 'start'], {env}), error => {
    assert.match(error.stderr, /尚未配置/); return true;
  });
});

test('doctor checks a real subprocess and git context without a model task or leaking secret', async t => {
  const {dir, env} = await local(t);
  const project = path.join(dir, 'project with spaces');
  await mkdir(project);
  await exec('git', ['init', '--quiet', project]);
  await writeFile(env.WECOM_CODEX_CONFIG, JSON.stringify({botId:'test-bot', secret:'never-print-this-secret', projectDir:project,
    codexPath:path.join(root, 'test/fixtures/fake-codex.mjs')}));
  const {stdout, stderr} = await exec(process.execPath, [cli, 'doctor'], {env:{...env, FAKE_RECORD:path.join(dir, 'should-not-exist')}});
  assert.match(stdout, /codex-cli 0\.99\.0/);
  assert.match(stdout, /检查通过/);
  assert.doesNotMatch(stdout + stderr, /never-print-this-secret/);
  const {access} = await import('node:fs/promises');
  await assert.rejects(access(path.join(dir, 'should-not-exist')));
});

test('doctor gives a specific error for a non-git project', async t => {
  const {dir, env} = await local(t);
  await writeFile(env.WECOM_CODEX_CONFIG, JSON.stringify({botId:'test-bot', secret:'never-print-this-secret', projectDir:dir,
    codexPath:path.join(root, 'test/fixtures/fake-codex.mjs')}));
  await assert.rejects(exec(process.execPath, [cli, 'doctor'], {env}), error => {
    assert.match(error.stderr, /Git/);
    assert.doesNotMatch(error.stderr, /never-print-this-secret/); return true;
  });
});
