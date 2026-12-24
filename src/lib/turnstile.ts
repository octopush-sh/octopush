/** Runs at most `max` jobs at once, in order. A job whose signal aborted
 *  before its turn came never starts, so a fast scroll past two hundred
 *  images reads only the ones it stops at. */
export function turnstile(max: number) {
  const waiting: { signal: AbortSignal; start: () => Promise<unknown> }[] = [];
  let running = 0;
  const next = () => {
    while (running < max && waiting.length > 0) {
      const { signal, start } = waiting.shift()!;
      if (signal.aborted) continue;
      running++;
      void start().finally(() => {
        running--;
        next();
      });
    }
  };
  return <T>(signal: AbortSignal, job: () => Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      waiting.push({ signal, start: () => Promise.resolve().then(job).then(resolve, reject) });
      next();
    });
}
