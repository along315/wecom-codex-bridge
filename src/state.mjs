import { mkdir, readFile, writeFile, rename, chmod, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export async function writePrivateJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
    await chmod(file, 0o600);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export class StateStore {
  #data;
  #pending = Promise.resolve();
  constructor(file, data) { this.file = file; this.#data = data; }
  get data() { return structuredClone(this.#data); }
  static async open(file) {
    let data;
    try { data = JSON.parse(await readFile(file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw new Error('状态文件损坏或无法读取，请检查文件后再启动；不会自动重置绑定。');
      data = { version: 1, ownerUserId: null, sessions: {}, messages: {} };
    }
    if (data.version !== 1 || !data.sessions || !data.messages || Array.isArray(data.messages) ||
        typeof data.sessions !== 'object' || typeof data.messages !== 'object' ||
        !(data.ownerUserId === null || typeof data.ownerUserId === 'string')) {
      throw new Error('状态文件格式不正确；不会自动重置绑定。');
    }
    for (const record of Object.values(data.messages)) {
      if (!record || typeof record !== 'object') throw new Error('状态文件包含无效任务。');
      if (['queued', 'running'].includes(record.status)) {
        record.status = 'interrupted'; record.finishedAt = Date.now();
      }
    }
    const store = new StateStore(file, data);
    await store.update(() => {});
    return store;
  }
  update(fn) {
    const operation = this.#pending.then(async () => {
      const next = structuredClone(this.#data);
      const result = fn(next);
      if (result?.then) throw new Error('State mutation must be synchronous');
      const entries = Object.entries(next.messages).sort((a, b) => (b[1].receivedAt ?? 0) - (a[1].receivedAt ?? 0));
      if (entries.length > 5000) {
        const keep = entries.filter(([, v], index) => index < 5000 || ['queued', 'running'].includes(v.status));
        next.messages = Object.fromEntries(keep);
      }
      await writePrivateJson(this.file, next);
      this.#data = next;
      return result;
    });
    this.#pending = operation.catch(() => {});
    return operation;
  }
}
