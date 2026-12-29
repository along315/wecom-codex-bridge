export class SerialQueue {
  #pending = [];
  #active = null;
  #closed = false;
  constructor(maxPending = 20) { this.maxPending = maxPending; }
  enqueue(key, work) {
    if (this.#closed) return Promise.reject(new Error('服务正在停止'));
    if (this.#pending.length >= this.maxPending) return Promise.reject(new Error('等待队列已满，请稍后重试'));
    return new Promise((resolve, reject) => {
      this.#pending.push({ key, work, resolve, reject, controller: new AbortController() });
      this.#pump();
    });
  }
  #pump() {
    if (this.#active || !this.#pending.length) return;
    const task = this.#pending.shift();
    this.#active = task;
    Promise.resolve().then(() => {
      if (task.controller.signal.aborted) throw new Error('任务已取消');
      return task.work(task.controller.signal);
    }).then(task.resolve, task.reject).finally(() => {
      this.#active = null;
      this.#pump();
    });
  }
  has(key) { return this.#active?.key === key || this.#pending.some(t => t.key === key); }
  cancel(key) {
    let count = 0;
    if (this.#active && (key === undefined || this.#active.key === key)) {
      this.#active.controller.abort(); count++;
    }
    this.#pending = this.#pending.filter(task => {
      if (key !== undefined && task.key !== key) return true;
      task.controller.abort(); task.reject(new Error('任务已取消')); count++; return false;
    });
    return count;
  }
  close() { this.#closed = true; this.cancel(); }
  snapshot() { return { running: Boolean(this.#active), pending: this.#pending.length }; }
}
