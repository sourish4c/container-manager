import { EventEmitter } from 'node:events';

// Simple fan-out: any state change emits 'changed'; SSE clients forward it so the UI refetches.
class Bus extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  changed(kind = 'state'): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.emit('changed', kind); }, 250);
    this.timer.unref?.();
  }
  stop(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }
}
export const bus = new Bus();
bus.setMaxListeners(100);
