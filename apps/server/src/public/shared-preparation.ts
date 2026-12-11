/** Each subscriber owns its cancellation; the worker stops only when nobody needs it. */
export class SharedPreparation<T, Key = string> {
  private jobs = new Map<Key, { controller: AbortController; promise: Promise<T>; listeners: Set<{ progress?: (value: number) => void }> }>();

  run(key: Key, options: { signal?: AbortSignal; onProgress?: (value: number) => void; onJoin?: (signal: AbortSignal) => void }, work: (signal: AbortSignal, progress: (value: number) => void) => Promise<T>): Promise<T> {
    if (options.signal?.aborted) return Promise.reject(options.signal.reason ?? new Error('Отменено'));
    let job = this.jobs.get(key);
    if (!job) {
      const controller = new AbortController();
      const listeners = new Set<{ progress?: (value: number) => void }>();
      const created = { controller, listeners, promise: null as unknown as Promise<T> };
      created.promise = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return work(controller.signal, (value) => {
        for (const listener of listeners) listener.progress?.(value);
      }); }).finally(() => { if (this.jobs.get(key) === created) this.jobs.delete(key); });
      job = created;
      this.jobs.set(key, job);
    }
    const current = job;
    return new Promise<T>((resolve, reject) => {
      const listener = { progress: options.onProgress };
      current.listeners.add(listener);
      let settled = false;
      const clean = () => { settled = true; current.listeners.delete(listener); options.signal?.removeEventListener('abort', abort); };
      const leave = (reason: unknown) => {
        if (settled) return;
        clean();
        if (!current.listeners.size) {
          if (this.jobs.get(key) === current) this.jobs.delete(key);
          current.controller.abort();
        }
        reject(reason);
      };
      const abort = () => leave(options.signal?.reason ?? new Error('Отменено'));
      options.signal?.addEventListener('abort', abort, { once: true });
      current.promise.then((value) => { if (!settled) { clean(); resolve(value); } }, (error) => { if (!settled) { clean(); reject(error); } });
      try { options.onJoin?.(current.controller.signal); }
      catch (error) { leave(error); }
    });
  }
}
