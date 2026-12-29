#!/usr/bin/env node
import { readFile, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { defaultConfigPath, expandHome, loadConfig, saveConfig, makeLogger, acquireLock } from './config.mjs';
import { StateStore } from './state.mjs';
import { resolveCodex, inspectCodex, runCodex } from './codex.mjs';
import { Bridge } from './bridge.mjs';

const exec = promisify(execFile);
const configFile = path.resolve(defaultConfigPath());
const DEFAULT_BOT_ID = process.env.WECOM_BOT_ID?.trim() || '';
let secretForErrors = '';
const HELP = `企业微信 × 本机 Codex

node src/cli.mjs setup        配置 Bot ID、Secret、项目目录与 Codex 路径
node src/cli.mjs doctor       检查本机环境（不会调用模型或连接企业微信）
node src/cli.mjs start        启动长连接，保持终端打开
node src/cli.mjs reset-owner  停止服务后清除绑定，下次启动重新配对
node src/cli.mjs help         查看此帮助

Mac 首次启动：bash Start.command
企业微信指令：/help /status /new /cancel /last
`;

async function hiddenQuestion(label) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在 Mac 的交互式终端运行 setup，以隐藏 Secret 输入。');
  return new Promise((resolve, reject) => {
    let value = '';
    const wasRaw = process.stdin.isRaw;
    const done = (error) => {
      process.stdin.off('data', onData);
      process.stdin.setRawMode(wasRaw ?? false);
      process.stdin.pause();
      process.stdout.write('\n');
      if (error) reject(error); else resolve(value.trim());
    };
    const onData = bytes => {
      for (const char of bytes.toString('utf8')) {
        if (char === '\r' || char === '\n') { done(); return; }
        if (char === '\u0003' || char === '\u0004') { done(new Error('配置已取消。')); return; }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ' && char !== '\u001b') value += char;
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', onData);
    process.stdout.write(label);
  });
}

async function setup() {
  if (!process.stdin.isTTY) throw new Error('请在 Mac 的交互式终端运行 npm run setup。');
  let old = {};
  try { old = JSON.parse(await readFile(configFile, 'utf8')); } catch {}
  const prompt = createInterface({input:process.stdin, output:process.stdout});
  let botId, projectDir, codexPath;
  try {
    console.log('配置保存在当前 Mac 用户的私有目录。Secret 输入不显示，也不会写进项目包。');
    const botIdDefault = old.botId || DEFAULT_BOT_ID;
    botId = (await prompt.question(`Bot ID${botIdDefault ? ' [' + botIdDefault + ']' : ''}：`)).trim() || botIdDefault;
    if (!botId) throw new Error('请填写自己的企业微信智能机器人 Bot ID。');
    const project = (await prompt.question(`代码项目绝对路径${old.projectDir ? ` [${old.projectDir}]` : ''}：`)).trim() || old.projectDir;
    if (!project) throw new Error('请填写你已经配置好 Codex 的代码项目目录。');
    projectDir = path.resolve(expandHome(project.replace(/^(['"])(.*)\1$/, '$2')));
    if (!(await stat(projectDir).catch(() => null))?.isDirectory()) throw new Error('项目目录不存在，请重新运行 setup。');
    codexPath = (await prompt.question(`Codex 可执行文件名称或完整路径 [${old.codexPath || 'codex'}]：`)).trim() || old.codexPath || 'codex';
    codexPath = expandHome(codexPath.replace(/^(['"])(.*)\1$/, '$2'));
  } finally { prompt.close(); }
  const secret = await hiddenQuestion(old.secret ? 'Secret（输入隐藏；回车保留已有值）：' : 'Secret（输入隐藏；建议填重置后的新值）：') || old.secret;
  secretForErrors = secret || '';
  // A running service must finish before replacing its settings.
  const unlock = await acquireLock(path.join(path.dirname(configFile), 'bridge.lock'));
  try { await saveConfig(configFile, {...old, botId, secret, projectDir, codexPath}); }
  finally { await unlock(); }
  console.log('配置已保存。接下来运行 npm run doctor；检查通过后运行 npm start。');
}

async function checkEnvironment(config, verbose = true) {
  const spec = resolveCodex(config.codexPath);
  const {version} = await inspectCodex({...spec, cwd:config.projectDir});
  try { await exec('git', ['-C', config.projectDir, 'rev-parse', '--show-toplevel'], {timeout:5000, maxBuffer:8192}); }
  catch { throw new Error('项目不是可访问的 Git 仓库，或未安装 Git。请选择你平时使用 Codex 的 Git 代码目录。'); }
  if (verbose) {
    console.log(`Codex：${version.replace(/[\r\n]/g, ' ').slice(0, 160)}`);
    console.log(`项目：${config.projectDir}`);
    console.log('本机环境检查通过。此检查没有验证 Codex 登录、数据库或企业微信网络；首次提问会实际验证。');
  }
  return spec;
}

async function resetOwner() {
  const unlock = await acquireLock(path.join(path.dirname(configFile), 'bridge.lock'));
  try {
    const store = await StateStore.open(path.join(path.dirname(configFile), 'state.json'));
    await store.update(s => { s.ownerUserId = null; s.sessions = {}; s.messages = {}; });
    console.log('已清除账号绑定与会话映射。再次 npm start 后，用新配对码绑定。旧答案文件仍保存在本机。');
  } finally { await unlock(); }
}

async function start(config) {
  const spec = await checkEnvironment(config, false);
  const unlock = await acquireLock(path.join(path.dirname(configFile), 'bridge.lock'));
  const log = makeLogger(config.secret);
  let client, bridge;
  const active = new Set();
  let stopResolve;
  let stopping = false;
  const stopped = new Promise(resolve => { stopResolve = resolve; });
  const requestStop = (code = 0) => {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    bridge?.shutdown();
    client?.disconnect();
    stopResolve();
  };
  const onSignal = () => requestStop(0);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const {WSClient, WSAuthFailureError, WSReconnectExhaustedError} = await import('@wecom/aibot-node-sdk');
    const store = await StateStore.open(path.join(path.dirname(configFile), 'state.json'));
    client = new WSClient({botId:config.botId, secret:config.secret, logger:log,
      reconnectInterval:1000, maxReconnectAttempts:-1, maxAuthFailureAttempts:3,
      heartbeatInterval:30000, requestTimeout:10000});
    bridge = new Bridge({client, config, store, logger:log,
      runner:options => runCodex({...spec, ...options})});
    client.on('message.text', frame => {
      if (stopping) return;
      const job = bridge.handle(frame).catch(() => log.error('处理消息失败，请检查本机状态目录和网络。'));
      active.add(job);
      job.finally(() => active.delete(job));
    });
    client.on('authenticated', () => {
      log.info('企业微信已连接。保持此终端打开；Ctrl+C 停止服务。');
      if (!store.data.ownerUserId) {
        console.log(`\n请在企业微信私聊机器人，发送以下内容（启动后 10 分钟内有效）：\n\n/bind ${bridge.pairingCode}\n`);
      } else log.info('账号已绑定，可以在企业微信直接发送问题。');
    });
    client.on('reconnecting', () => log.warn('连接中断，正在重连。'));
    client.on('event.disconnected_event', () => {
      log.error('另一个客户端使用了同一机器人，当前连接已被替换。请保留一个启动窗口。');
      requestStop(1);
    });
    client.on('error', error => {
      if (error instanceof WSAuthFailureError) {
        log.error('企业微信鉴权失败。请检查或重置 Secret，再运行 npm run setup。'); requestStop(1);
      } else if (error instanceof WSReconnectExhaustedError) {
        log.error('企业微信重连失败，请检查网络后重启。'); requestStop(1);
      } else log.warn('企业微信连接或请求异常；等待重连，必要时检查网络。');
    });
    log.info(`正在连接企业微信，项目：${path.basename(config.projectDir)}。尚未收到问题，不会调用模型。`);
    if (!stopping) client.connect();
    await stopped;
  } finally {
    bridge?.shutdown();
    client?.disconnect();
    // Cancellation kills the subprocess group; allow state persistence to finish.
    await Promise.allSettled([...active]);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await unlock();
    log.info('桥接服务已停止。');
  }
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('需要 Node.js 20 或更新版本。');
  const command = process.argv[2] || 'help';
  if (['help', '--help', '-h'].includes(command)) { console.log(HELP); return; }
  if (command === 'setup') { await setup(); return; }
  if (command === 'reset-owner') { await resetOwner(); return; }
  if (!['doctor', 'start'].includes(command)) throw new Error('未知命令，请运行 node src/cli.mjs help。');
  const config = await loadConfig(configFile);
  secretForErrors = config.secret;
  if (command === 'doctor') await checkEnvironment(config);
  else await start(config);
}

main().catch(error => {
  console.error(`错误：${String(error.message).split(secretForErrors || '\0').join('[已隐藏]')}`);
  process.exitCode = 1;
});
