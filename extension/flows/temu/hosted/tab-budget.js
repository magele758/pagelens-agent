// One budget shared by both daily collectors and the two listing platforms.
export function createHostedTabBudget() {
  let available = 3;
  const queue = [];
  function drain() {
    while (queue.length && queue[0].slots <= available) {
      const entry = queue.shift();
      available -= entry.slots;
      entry.resolve();
    }
  }
  return async (task, signal, slots = 1) => {
    if (!Number.isInteger(slots) || slots < 1 || slots > 3) throw new RangeError("并发工作位须在 1 到 3 之间。");
    signal?.throwIfAborted();
    let entry;
    const onAbort = () => {
      const index = queue.indexOf(entry);
      if (index < 0) return;
      queue.splice(index, 1);
      entry.reject(signal.reason);
      drain();
    };
    await new Promise((resolve, reject) => {
      entry = { slots, resolve, reject };
      queue.push(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
      drain();
    }).finally(() => signal?.removeEventListener("abort", onAbort));
    try {
      signal?.throwIfAborted();
      return await task();
    } finally {
      available += slots;
      drain();
    }
  };
}
