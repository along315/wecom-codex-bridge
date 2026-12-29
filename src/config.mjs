import { mkdir, readFile, open, unlink, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writePrivateJson } from './state.mjs';

export function defaultConfigPath() {
  return process.env.WECOM_CODEX_CONFIG || path.join(homedir(), 'Library', 'Application Support', 'WeComCodexBridge', 'config.json');
}
export function expandHome(input) {
  return input === '~' ? homedir() : input.startsWith('~/') ? path.join(homedir(), input.slice(2)) : input;
}
export function validateConfig(input) {
  if (!input || typeof input !== 'object') throw new Error('配置格式不正确。');
  if (typeof input.botId !== 'string' || !input.botId.trim()) throw new Error('请填写 Bot ID。');
  if (typeof input.secret !== 'string' || !input.secret.trim()) throw new Error('请填写 Secret。');
  if (typeof input.projectDir !== 'string' || !path.isAbsolute(input.projectDir)) throw new Error('项目目录必须是绝对路径。');
  const timeoutMs = input.timeoutMs ?? 600_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3_600_000) throw new Error('timeoutMs 必须介于 1000 与 3600000。');
  const maxPending = input.maxPending ?? 20;
  if (!Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > 50) throw new Error('maxPending 必须介于 1 与 50。');
  if (input.codexPath !== undefined && (typeof input.codexPath !== 'string' || !input.codexPath.trim())) throw new Error('codexPath 必须是 Codex 可执行文件名称或路径。');
  return { botId: input.botId.trim(), secret: input.secret.trim(), projectDir: path.resolve(input.projectDir),
    codexPath: input.codexPath ?? 'codex', timeoutMs, maxPending };
}
export async function saveConfig(file, input) { await writePrivateJson(file, validateConfig(input)); }
export async function loadConfig(file) {
  let input;
  try { input = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error('尚未配置，请先运行 npm run setup。');
    throw new Error('配置文件无法读取或格式不正确，请运行 npm run setup。');
  }
  const config = validateConfig(input);
  const info = await stat(config.projectDir).catch(() => null);
  if (!info?.isDirectory()) throw new Error('项目目录不存在，请运行 npm run setup 重新选择。');
  return { ...config, taskDir: path.join(path.dirname(file), 'tasks') };
}
export function makeLogger(secret, output = line => console.log(line)) {
  const emit = (level, message) => {
    const redacted = String(message).split(secret || '\0').join('[已隐藏]').replace(/[\r\n]/g, ' ').slice(0, 700);
    output(`[${new Date().toLocaleTimeString()}] ${level} ${redacted}`);
  };
  return { debug() {}, info(message) { emit('INFO', message); }, warn(message) { emit('WARN', message); }, error(message) { emit('ERROR', message); } };
}
export async function acquireLock(file) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(file, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify({ pid: process.pid, token })); }
      finally { await handle.close(); }
      return async () => {
        try {
          const current = JSON.parse(await readFile(file, 'utf8'));
          if (current.token === token) await unlink(file);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let raw, old;
      try { raw = await readFile(file, 'utf8'); old = JSON.parse(raw); }
      catch { throw new Error('运行锁无法读取，请确认没有服务运行后删除 bridge.lock。'); }
      if (!Number.isInteger(old.pid) || old.pid <= 0) throw new Error('运行锁无效，请确认没有服务运行后删除 bridge.lock。');
      let alive = true;
      try { process.kill(old.pid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; }
      if (alive) throw new Error('桥接服务已经运行，请先停止原来的启动窗口。');
      if (await readFile(file, 'utf8') === raw) await unlink(file);
    }
  }
  throw new Error('无法获取运行锁，请稍后重试。');
}
