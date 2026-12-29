import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

function failure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const cancelled = () => failure('CODEX_CANCELLED', 'Codex 任务已取消。');

function childEnvironment(env) {
  const result = {...process.env, ...env};
  for (const name of Object.keys(result)) {
    if (/^(?:WECOM_|BRIDGE_|AIBOT_|BOT_(?:ID|SECRET|TOKEN)$)/i.test(name)) delete result[name];
  }
  return result;
}

/** Resolve one executable, never a shell command string. Node wrappers need no executable bit. */
export function resolveCodex(input, env = process.env) {
  const requested = input || env.CODEX_BIN || 'codex';
  if (typeof requested !== 'string' || requested.includes('\0')) {
    throw failure('CODEX_NOT_FOUND', '找不到 Codex CLI，请在本机设置可执行文件路径。');
  }
  const candidates = requested.includes('/') || requested.includes('\\')
    ? [path.resolve(requested)]
    : (env.PATH || '').split(path.delimiter).map(dir => path.resolve(dir || '.', requested));
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue;
      const wrapper = /\.(?:mjs|cjs|js)$/i.test(candidate);
      accessSync(candidate, wrapper ? constants.R_OK : constants.X_OK);
      return wrapper ? {command: process.execPath, commandArgs: [candidate]} : {command: candidate, commandArgs: []};
    } catch { /* Try the next PATH entry. */ }
  }
  throw failure('CODEX_NOT_FOUND', '找不到 Codex CLI，请在本机设置可执行文件路径。');
}

/** Drain child streams as they arrive; only a bounded JSONL line is retained. */
function execute({command, args, cwd, env, prompt, timeoutMs, signal, onLine}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(cancelled()); return; }
    let child;
    let timeout;
    let killTimer;
    let closed = false;
    let settled = false;
    let exitCode;
    let problem;
    let totalBytes = 0;
    let pending = '';
    const decoder = new StringDecoder('utf8');

    const finish = () => {
      if (!closed || killTimer || settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (problem) reject(problem);
      else if (exitCode !== 0) reject(failure('CODEX_EXIT', 'Codex 执行失败，请检查本机配置。'));
      else resolve();
    };
    const killGroup = signalName => {
      if (!child?.pid) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, signalName);
        else child.kill(signalName);
      } catch { /* The group may already have exited. */ }
    };
    const stop = error => {
      if (problem || settled) return;
      problem = error;
      killGroup('SIGTERM');
      if (child?.pid) {
        // Do not clear this when the leader exits: descendants may ignore SIGTERM.
        killTimer = setTimeout(() => {
          killGroup('SIGKILL');
          killTimer = undefined;
          finish();
        }, 200);
      }
      finish();
    };
    const abort = () => stop(cancelled());
    const consume = chunk => {
      if (problem) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_STDOUT_BYTES) {
        stop(failure('CODEX_OUTPUT_LIMIT', 'Codex 输出超过本机大小限制。'));
        return;
      }
      pending += decoder.write(chunk);
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
          stop(failure('CODEX_OUTPUT_LIMIT', 'Codex 输出超过本机大小限制。'));
          return;
        }
        if (line.trim()) onLine(line, stop);
        if (problem) return;
      }
      if (Buffer.byteLength(pending) > MAX_LINE_BYTES) stop(failure('CODEX_OUTPUT_LIMIT', 'Codex 输出超过本机大小限制。'));
    };

    try {
      child = spawn(command, args, {cwd, env: childEnvironment(env), shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe']});
    } catch {
      reject(failure('CODEX_START', '无法启动 Codex CLI，请检查本机可执行文件和项目目录。'));
      return;
    }
    child.on('error', () => {
      problem ||= failure('CODEX_START', '无法启动 Codex CLI，请检查本机可执行文件和项目目录。');
    });
    child.stdout.on('data', consume);
    // Never retain or disclose raw stderr, which may contain credentials/tool data.
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {}); // Early child exit can close stdin before it is consumed.
    child.on('close', code => {
      closed = true;
      exitCode = code;
      if (!problem) {
        pending += decoder.end();
        if (pending.trim()) onLine(pending, stop);
      }
      finish();
    });
    signal?.addEventListener('abort', abort, {once: true});
    timeout = setTimeout(() => stop(failure('CODEX_TIMEOUT', 'Codex 任务超时。')), timeoutMs);
    if (signal?.aborted) abort();
    child.stdin.end(prompt);
  });
}

/** Run the existing local Codex configuration with per-invocation read-only policy. */
export async function runCodex({command, commandArgs = [], cwd, prompt, threadId, taskDir, timeoutMs = DEFAULT_TIMEOUT_MS, signal, onThread, env}) {
  if (signal?.aborted) throw cancelled();
  if (typeof command !== 'string' || !Array.isArray(commandArgs) || typeof prompt !== 'string' || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw failure('CODEX_INPUT', '本机 Codex 任务配置无效。');
  }
  let outputDir;
  let selectedThread = threadId;
  let completed = false;
  let turnFailed = false;
  let callbackWork = Promise.resolve();
  let callbackError;
  try {
    const base = path.resolve(taskDir || tmpdir());
    await mkdir(base, {recursive: true, mode: 0o700});
    outputDir = await mkdtemp(path.join(base, 'codex-'));
    await chmod(outputDir, 0o700);
    const output = path.join(outputDir, 'answer.md');
    // Create privately before the child opens the destination.
    const handle = await open(output, 'wx', 0o600);
    await handle.close();
    const args = [...commandArgs, 'exec', '--sandbox', 'read-only', '--json', '--config', 'approval_policy="never"', '--output-last-message', output];
    if (threadId) args.push('resume', threadId);
    args.push('-');
    await execute({command, args, cwd, env, prompt, timeoutMs, signal, onLine(line, stop) {
      let event;
      try {
        event = JSON.parse(line);
        if (!event || typeof event !== 'object' || typeof event.type !== 'string') throw new Error();
      } catch {
        stop(failure('CODEX_PROTOCOL', 'Codex 返回了无效的执行事件。'));
        return;
      }
      if (event.type === 'thread.started' && typeof event.thread_id === 'string' && event.thread_id) {
        selectedThread = event.thread_id;
        if (onThread) {
          callbackWork = callbackWork.then(() => onThread(event.thread_id)).catch(() => {
            callbackError ||= failure('CODEX_STATE', '无法保存 Codex 会话，请检查本机状态目录。');
            stop(callbackError);
          });
        }
      }
      if (event.type === 'turn.completed') completed = true;
      if (event.type === 'turn.failed' || event.type === 'error') turnFailed = true;
    }});
    await callbackWork;
    if (callbackError) throw callbackError;
    if (signal?.aborted) throw cancelled();
    if (!completed || turnFailed) throw failure('CODEX_INCOMPLETE', 'Codex 未成功完成任务。');
    const answerHandle = await open(output, 'r');
    let answer;
    try {
      const info = await answerHandle.stat();
      if (!info.isFile() || info.size > MAX_ANSWER_BYTES) throw failure('CODEX_OUTPUT_LIMIT', 'Codex 回答超过本机大小限制。');
      // Bounded read even if a descendant continues writing after the CLI exits.
      const bytes = Buffer.alloc(Math.min(info.size + 1, MAX_ANSWER_BYTES + 1));
      const {bytesRead} = await answerHandle.read(bytes, 0, bytes.length, 0);
      if (bytesRead > MAX_ANSWER_BYTES) throw failure('CODEX_OUTPUT_LIMIT', 'Codex 回答超过本机大小限制。');
      answer = bytes.subarray(0, bytesRead).toString('utf8');
    } finally { await answerHandle.close(); }
    if (!answer.trim()) throw failure('CODEX_EMPTY', 'Codex 未返回最终回答。');
    return {threadId: selectedThread, answer};
  } catch (error) {
    if (error.code?.startsWith('CODEX_')) throw error;
    throw failure('CODEX_LOCAL', '无法读取本机 Codex 任务结果，请检查本机配置。');
  } finally {
    // A failed/cancelled turn still has a real session ID worth preserving.
    await callbackWork;
    if (outputDir) await rm(outputDir, {recursive: true, force: true}).catch(() => {});
  }
}

/** Doctor-only capability check; --version never starts a model turn. */
export async function inspectCodex({command, commandArgs = [], cwd, env, timeoutMs = 5000}) {
  let version = '';
  await execute({command, args: [...commandArgs, '--version'], cwd, env, timeoutMs, onLine(line, stop) {
    if (Buffer.byteLength(version) + Buffer.byteLength(line) > 8192) {
      stop(failure('CODEX_OUTPUT_LIMIT', 'Codex 版本输出超过预期大小。'));
      return;
    }
    version += `${version ? '\n' : ''}${line}`;
  }});
  if (!version.trim()) throw failure('CODEX_VERSION', 'Codex CLI 未返回版本信息。');
  return {version};
}
