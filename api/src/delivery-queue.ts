/**
 * Small in-process work queue for notification delivery, so a slow or dead endpoint can never stall the
 * monitor's reconciliation pass. Tasks start immediately until `concurrency` is reached, then wait in a
 * bounded FIFO; when the FIFO is full the oldest waiting task is dropped and reported.
 */

export interface DeliveryQueueOptions {
  concurrency?: number;
  capacity?: number;
  /** Called with the number of tasks still waiting when one had to be dropped. */
  onDrop?: (waiting: number) => void;
}

export class DeliveryQueue {
  private queue: Array<() => Promise<void>> = [];
  private inflight = 0;
  private dropped = 0;
  private readonly concurrency: number;
  private readonly capacity: number;
  private readonly onDrop?: (waiting: number) => void;

  constructor(opts: DeliveryQueueOptions = {}) {
    this.concurrency = Math.max(1, opts.concurrency ?? 4);
    this.capacity = Math.max(1, opts.capacity ?? 100);
    this.onDrop = opts.onDrop;
  }

  get pending(): number { return this.queue.length; }
  get running(): number { return this.inflight; }
  get droppedCount(): number { return this.dropped; }

  /** Schedules a task. Returns false when it had to drop an older waiting task to make room. */
  push(task: () => Promise<void>): boolean {
    let accepted = true;
    if (this.queue.length >= this.capacity) {
      const waiting = this.queue.length;
      this.queue.shift();
      this.dropped++;
      accepted = false;
      this.onDrop?.(waiting);
    }
    this.queue.push(task);
    void this.pump();
    return accepted;
  }

  /** Resolves when nothing is queued or running. Only for tests and shutdown. */
  async idle(): Promise<void> {
    while (this.inflight > 0 || this.queue.length > 0) await new Promise(r => setTimeout(r, 5));
  }

  private pump(): void {
    while (this.inflight < this.concurrency && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.inflight++;
      void task().catch(() => { /* a task must never reject; callers log their own errors */ }).finally(() => {
        this.inflight--;
        this.pump();
      });
    }
  }
}
