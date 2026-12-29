import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SerialQueue } from './queue.mjs';

const HELP = '发送问题即可调用本机 Codex。\n\n/help 或 /帮助：帮助\n/status 或 /状态：运行状态\n/new 或 /新会话：开始新的上下文\n/cancel 或 /取消：取消当前及排队任务\n/last 或 /上次结果：重新发送最近保存的答案\n\n仅支持已绑定账号的单聊文本消息。';
const aliases = new Map([['/帮助','/help'], ['/状态','/status'], ['/新会话','/new'], ['/取消','/cancel'], ['/上次结果','/last'], ['/绑定','/bind']]);
const quiet = { info() {}, warn() {}, error() {} };

export class Bridge {
  constructor({ client, config, store, runner, logger = quiet, pairingCode,
    pairingExpiresAt = Date.now() + 10 * 60_000 }) {
    Object.assign(this, { client, config, store, runner, logger, pairingExpiresAt });
    this.pairingCode = pairingCode ?? randomBytes(8).toString('hex');
    this.queue = new SerialQueue(config.maxPending ?? 20);
    this.stopping = false;
  }
  redact(text) { return this.config.secret ? String(text).split(this.config.secret).join('[已隐藏]') : String(text); }
  async reply(frame, streamId, text, finish = true) {
    await this.client.replyStream(frame, streamId, this.redact(text), finish);
  }
  async handle(frame) {
    if (this.stopping) return;
    const body = frame?.body;
    if (!body || body.chattype !== 'single' || typeof body.from?.userid !== 'string' ||
        typeof body.msgid !== 'string' || !body.msgid || !frame.headers?.req_id ||
        (body.aibotid && body.aibotid !== this.config.botId)) return;
    if (body.msgtype !== 'text' || typeof body.text?.content !== 'string') return;
    const user = body.from.userid;
    const text = body.text.content.trim();
    if (!text) return;
    const streamId = randomUUID();
    const words = text.split(/\s+/);
    const command = aliases.get(words[0]) ?? words[0];
    if (command === '/bind') {
      if (this.store.data.ownerUserId) {
        if (this.store.data.ownerUserId === user) await this.reply(frame, streamId, '已绑定，可以直接发送问题。');
        return;
      }
      const supplied = Buffer.from(words[1] ?? '');
      const expected = Buffer.from(this.pairingCode);
      const matches = supplied.length === expected.length && timingSafeEqual(supplied, expected);
      if (!matches || Date.now() > this.pairingExpiresAt) {
        await this.reply(frame, streamId, '配对码不正确或已过期，请在本机启动窗口查看；过期后重启服务生成新码。');
        return;
      }
      const bound = await this.store.update(s => {
        if (s.ownerUserId) return s.ownerUserId === user;
        s.ownerUserId = user; return true;
      });
      if (bound) await this.reply(frame, streamId, '绑定成功。\n\n' + HELP);
      return;
    }
    if (this.store.data.ownerUserId !== user) {
      if (!this.store.data.ownerUserId) await this.reply(frame, streamId, '请在本机启动窗口查看配对码，并发送 /bind 配对码。');
      return;
    }
    if (Buffer.byteLength(text) > 48_000) {
      await this.reply(frame, streamId, '问题过长，请缩短为 48 KB 以内的文本。'); return;
    }
    const messageKey = `${this.config.botId}:${body.msgid}`;
    const key = `dm:${user}:${this.config.projectDir}`;
    const claimed = await this.store.update(s => {
      if (Object.hasOwn(s.messages, messageKey)) return false;
      s.messages[messageKey] = { status: 'queued', receivedAt: Date.now(), userId: user, sessionKey: key };
      return true;
    });
    if (!claimed) return;
    const mark = changes => this.store.update(s => Object.assign(s.messages[messageKey], changes));
    if (text.startsWith('/')) {
      try {
        if (command === '/help') await this.reply(frame, streamId, HELP);
        else if (command === '/status') {
          const snapshot = this.queue.snapshot();
          await this.reply(frame, streamId, `服务在线。\n当前任务：${snapshot.running ? '执行中' : '空闲'}\n排队任务：${snapshot.pending}\n项目：${path.basename(this.config.projectDir)}\n会话：${this.store.data.sessions[key] ? '已建立' : '新会话'}`);
        } else if (command === '/new') {
          if (this.queue.has(key)) await this.reply(frame, streamId, '当前还有任务，请先 /cancel，等待取消完成后再 /new。');
          else {
            await this.store.update(s => { delete s.sessions[key]; });
            await this.reply(frame, streamId, '已切换为新会话，下一个问题将从新的上下文开始。');
          }
        } else if (command === '/cancel') {
          const count = this.queue.cancel(key);
          await this.reply(frame, streamId, count ? `已请求取消 ${count} 个任务。` : '当前没有需要取消的任务。');
        } else if (command === '/last') {
          const last = Object.values(this.store.data.messages)
            .filter(m => m.sessionKey === key && m.answerFile)
            .sort((a,b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))[0];
          if (!last) await this.reply(frame, streamId, '还没有已保存的答案。');
          else await this.deliver(frame, streamId, await readFile(last.answerFile, 'utf8'), body.msgid);
        } else await this.reply(frame, streamId, '未知指令。\n\n' + HELP);
        await mark({ status: 'done', finishedAt: Date.now() });
      } catch (error) {
        await mark({ status: 'delivery_failed', finishedAt: Date.now() });
        this.logger.warn('命令回复发送失败。');
      }
      return;
    }
    const initialReply = this.reply(frame, streamId, this.queue.snapshot().running ? '已收到，正在排队。可发送 /status 或 /cancel。' : '已收到，正在调用本机 Codex。', false)
      .catch(() => this.logger.warn('初始状态发送失败，任务将继续并保存结果。'));
    try {
      await this.queue.enqueue(key, async signal => {
        await initialReply;
        if (signal.aborted) throw new Error('任务已取消');
        await mark({ status: 'running' });
        const taskId = randomUUID();
        const result = await this.runner({
          cwd: this.config.projectDir, prompt: text,
          threadId: this.store.data.sessions[key], taskDir: this.config.taskDir,
          timeoutMs: this.config.timeoutMs, signal,
          onThread: id => this.store.update(s => { s.sessions[key] = id; })
        });
        const answer = this.redact(result.answer);
        await mkdir(this.config.taskDir, { recursive: true, mode: 0o700 });
        const answerFile = path.join(this.config.taskDir, `${taskId}.md`);
        await writeFile(answerFile, answer, { mode: 0o600, flag: 'wx' });
        await this.store.update(s => {
          s.sessions[key] = result.threadId;
          Object.assign(s.messages[messageKey], { status: 'done', finishedAt: Date.now(), answerFile });
        });
        try { await this.deliver(frame, streamId, answer, taskId); }
        catch {
          await mark({ status: 'delivery_failed' });
          this.logger.warn('答案已保存，发送失败；连接恢复后可发送 /last 取回，不会重复执行任务。');
        }
      });
    } catch (error) {
      await mark({ status: 'failed', finishedAt: Date.now() });
      const reason = /取消/.test(error.message) ? '任务已取消。' : /超时/.test(error.message) ? '任务超时，已停止。' : /队列已满/.test(error.message) ? '等待队列已满，请稍后重试。' : '任务执行失败，请查看本机运行窗口或运行 npm run doctor 检查环境。';
      this.logger.warn(reason);
      try { await this.reply(frame, streamId, reason + '\n如需放弃当前上下文，可发送 /new。'); }
      catch { this.logger.warn('失败通知未能发送。'); }
    }
  }
  async deliver(frame, streamId, answer, taskId) {
    if (Buffer.byteLength(answer) <= 20_000) {
      await this.reply(frame, streamId, answer); return;
    }
    const filename = `codex-answer-${String(taskId).replace(/[^a-zA-Z0-9-]/g, '').slice(0,40)}.md`;
    const upload = await this.client.uploadMedia(Buffer.from(answer, 'utf8'), { type: 'file', filename });
    await this.reply(frame, streamId, '分析完成，完整答案较长，将以 Markdown 文件发送。');
    await this.client.sendMediaMessage(frame.body.from.userid, 'file', upload.media_id);
  }
  shutdown() { this.stopping = true; this.queue.close(); }
}
