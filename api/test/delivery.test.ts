import { describe, expect, it, vi } from 'vitest';
import { DeliveryQueue } from '../src/delivery-queue.js';

describe('delivery queue', () => {
  it('runs tasks up to the concurrency limit and drains the rest', async () => {
    const q = new DeliveryQueue({ concurrency: 2 });
    let running = 0, peak = 0;
    const done: number[] = [];
    const gates: Array<() => void> = [];
    const started: Array<() => void> = [];
    const reached = Array.from({ length: 5 }, (_, i) => new Promise<void>(resolve => { started[i] = resolve; }));
    for (let i = 0; i < 5; i++) {
      q.push(async () => {
        running++; peak = Math.max(peak, running);
        started[i]!();
        await new Promise<void>(resolve => { gates[i] = resolve; });
        running--; done.push(i);
      });
    }
    await Promise.all([reached[0]!, reached[1]!]);
    expect(q.pending).toBe(3); // two started, three waiting
    gates[0]!(); gates[1]!();
    await Promise.all([reached[2]!, reached[3]!]);
    expect(q.pending).toBe(1);
    gates[2]!(); gates[3]!();
    await reached[4]!;
    gates[4]!();
    await q.idle();
    expect(peak).toBe(2);
    expect(done.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
    expect(q.pending).toBe(0);
    expect(q.running).toBe(0);
  });

  it('drops the oldest waiting task when the queue is full, and reports it', async () => {
    const onDrop = vi.fn();
    const q = new DeliveryQueue({ concurrency: 1, capacity: 2, onDrop });
    const order: string[] = [];
    let release!: () => void;
    const blocking = () => new Promise<void>(r => { order.push('running'); release = r; });
    q.push(blocking);
    q.push(async () => { order.push('first-waiting'); });
    q.push(async () => { order.push('second-waiting'); });
    const accepted = q.push(async () => { order.push('third-waiting'); }); // queue full: drops "first-waiting"
    expect(accepted).toBe(false);
    expect(onDrop).toHaveBeenCalledWith(2);
    expect(q.droppedCount).toBe(1);
    release();
    await q.idle();
    expect(order).toEqual(['running', 'second-waiting', 'third-waiting']);
  });

  it('survives a rejecting task and keeps going', async () => {
    const q = new DeliveryQueue({ concurrency: 1 });
    const seen: string[] = [];
    q.push(async () => { throw new Error('boom'); });
    q.push(async () => { seen.push('after'); });
    await q.idle();
    expect(seen).toEqual(['after']);
    expect(q.droppedCount).toBe(0);
  });
});
