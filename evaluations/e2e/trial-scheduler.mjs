// Claim each planned unit once. A started unit finishes accounting before a fatal error is returned.
export async function scheduleTrials({ jobs, concurrency, signal, canStart, execute }) {
  let index = 0;
  let fatal;
  async function consume() {
    for (;;) {
      if (signal?.aborted || fatal) return;
      const job = jobs[index++];
      if (!job) return;
      try {
        if (!canStart(job)) return;
        await execute(job);
      } catch (error) { fatal ??= error; }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, consume));
  if (fatal) throw fatal;
}
