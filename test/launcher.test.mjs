import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const launcher = fileURLToPath(new URL('../Start.command', import.meta.url));
async function fixture(t, body) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bridge-runtime-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const bin = path.join(dir, 'selected runtime');
  await mkdir(bin);
  await writeFile(path.join(bin, 'node'), '#!/bin/bash\n' + body, {mode:0o755});
  await writeFile(path.join(bin, 'npm'), '#!/bin/bash\necho unexpected-npm-call >> "$LAUNCH_TEST_LOG"\nexit 99\n', {mode:0o755});
  const marker = path.join(dir, 'node.log');
  const env = {...process.env, PATH:bin + ':/usr/bin:/bin', LAUNCH_TEST_LOG:marker};
  return {dir, bin, marker, env};
}

test('launcher preserves inherited runtime priority and stops on a crashed Node', async t => {
  const f = await fixture(t, 'printf "%s\\n" "$PATH" > "$LAUNCH_TEST_LOG"\nexit 134\n');
  let failure;
  try { await exec('/bin/bash', [launcher], {env:f.env}); } catch (error) { failure = error; }
  assert.equal(failure?.code, 134);
  const childPath = (await readFile(f.marker, 'utf8')).trim();
  assert.equal(childPath.split(':')[0], f.bin);
  assert.match(failure.stdout + failure.stderr, /Node.*134|134.*Node/);
  assert.ok((failure.stdout + failure.stderr).includes(path.join(f.bin, 'node')));
});

test('check-node reports runtime health without installing dependencies or invoking the bridge', async t => {
  const f = await fixture(t, `printf '%s\\n' "$*" >> "$LAUNCH_TEST_LOG"
case "$1" in
  --version) printf 'v24.0.0\\n'; exit 0;;
  -e) exit 0;;
  *) echo 'unexpected bridge invocation' >&2; exit 99;;
esac
`);
  const {stdout} = await exec('/bin/bash', [launcher, '--check-node'], {env:f.env});
  assert.match(stdout, /Node.*检查通过/);
  const calls = await readFile(f.marker, 'utf8');
  assert.match(calls, /--version/);
  assert.match(calls, /-e /);
  assert.doesNotMatch(calls, /src\/cli|--input-type|unexpected-npm-call/);
});

test('check-node distinguishes a runtime that reports a version but cannot execute JavaScript', async t => {
  const f = await fixture(t, 'if [ "$1" = "--version" ]; then echo v24.0.0; exit 0; fi\nexit 134\n');
  await assert.rejects(exec('/bin/bash', [launcher, '--check-node'], {env:f.env}), error => {
    assert.equal(error.code, 134);
    assert.match(error.stdout + error.stderr, /134/);
    assert.ok((error.stdout + error.stderr).includes(path.join(f.bin, 'node')));
    return true;
  });
});
