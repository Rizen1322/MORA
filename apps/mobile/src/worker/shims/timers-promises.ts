/** node:timers/promises */
function delay<T>(ms = 0, value?: T, opts?: { signal?: AbortSignal }): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const signal = opts?.signal;
    signal?.throwIfAborted();
    const cancel = () => { globalThis.clearTimeout(t); reject(signal?.reason); };
    const t = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve(value);
    }, ms);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}
export { delay as setTimeout };
export default { setTimeout: delay };
