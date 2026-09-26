// Waiting on the engine from the main thread, for recording and the
// loopback measurement: it answers through telemetry, not messages, so
// these poll.

/** How long to wait for the engine to start, place the ring and connect the input. */
const READY_TIMEOUT_MS = 3000;
/** How long to wait for the engine to apply capture-off; a suspended context never will. */
const DRAIN_TIMEOUT_MS = 250;

/** Polls `get` until it returns something, or throws after `timeoutMs`. */
export async function until<T>(
  get: () => T | null,
  timeoutMs = READY_TIMEOUT_MS,
  failure = 'the audio engine or input didn’t become ready',
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = get();
    if (value !== null) return value;
    if (performance.now() > deadline) throw new Error(failure);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Resolves once the engine has rendered `blocks` more blocks, or after `DRAIN_TIMEOUT_MS`. */
export async function blocksPassed(
  telemetry: () => { blockCounter: number },
  blocks: number,
): Promise<void> {
  const from = telemetry().blockCounter;
  const deadline = performance.now() + DRAIN_TIMEOUT_MS;
  while ((telemetry().blockCounter - from) >>> 0 < blocks && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
}
