/** Claim the first send synchronously. After failure only one waiter may retry
 * creation. Access checks remain with the sender, after every asynchronous wait.
 */
export function createFirstSessionQueue() {
  const pending = new Map<string, Promise<string | undefined>>();
  return {
    claim(key: string): { wait: Promise<string | undefined> } | { finish: (sessionId?: string) => void } {
      const wait = pending.get(key);
      if (wait) return { wait };
      let resolve!: (sessionId?: string) => void;
      const result = new Promise<string | undefined>((done) => {
        resolve = done;
      });
      pending.set(key, result);
      return {
        finish(sessionId) {
          if (pending.get(key) !== result) return;
          pending.delete(key);
          resolve(sessionId);
        },
      };
    },
  };
}
