/** A single bounded grace period shared by HTTP close and background drain during shutdown. */
export const SHUTDOWN_DRAIN_MS = 20_000;

/** Resolve true when work settles before timeoutMs, false when the timeout wins. */
export async function drainWithin(work: Promise<unknown>, timeoutMs = SHUTDOWN_DRAIN_MS): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>(resolve => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  const done = Promise.resolve(work).then(() => true, () => false);
  const ok = await Promise.race([done, timeout]);
  if (timer) clearTimeout(timer);
  return ok;
}
