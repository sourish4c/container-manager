import crypto from 'node:crypto';

/** Progress reporting for long actions (image and stack updates). Every method is a no-op when nobody listens. */
export interface Progress {
  /** Mark the step as started (earlier running steps are marked done). */
  step(label: string): void;
  log(text: string): void;
}
export const NO_PROGRESS: Progress = { step() {}, log() {} };

export type StepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped';
export interface JobView {
  id: string; title: string; status: 'running' | 'done' | 'failed'; steps: { label: string; state: StepState }[];
  lines: string[]; message: string | null; error: string | null; startedAt: number; finishedAt: number | null;
}

const MAX_LINES = 400;
const KEEP_MS = 3600_000;
// Terminal control sequences and progress-bar carriage returns from docker/compose output.
// The control characters are the point of this regex (ESC sequences and carriage returns), not an accident.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export class JobStore {
  private jobs = new Map<string, JobView>();
  private active = new Set<Promise<void>>();

  get(id: string): JobView | undefined { return this.jobs.get(id); }

  /** Starts `run` in the background and returns the job right away. `steps` is the plan the UI shows; extra steps are appended. */
  start(title: string, steps: string[], run: (p: Progress) => Promise<string>, onFinish?: () => Promise<void>): JobView {
    for (const [id, j] of this.jobs) if (j.status !== 'running' && Date.now() - (j.finishedAt ?? 0) > KEEP_MS) this.jobs.delete(id);
    const job: JobView = {
      id: crypto.randomUUID(), title, status: 'running', steps: steps.map(label => ({ label, state: 'pending' })),
      lines: [], message: null, error: null, startedAt: Date.now(), finishedAt: null,
    };
    this.jobs.set(job.id, job);
    const p: Progress = {
      step: label => {
        for (const s of job.steps) if (s.state === 'running') s.state = 'done';
        const hit = job.steps.find(s => s.label === label);
        if (hit) hit.state = 'running'; else job.steps.push({ label, state: 'running' });
      },
      log: text => {
        for (const raw of text.replace(ANSI, '').split(/[\r\n]+/)) {
          const l = raw.trimEnd();
          if (!l) continue;
          job.lines.push(l.slice(0, 300));
          if (job.lines.length > MAX_LINES) job.lines.splice(0, job.lines.length - MAX_LINES);
        }
      },
    };
    const work = (async () => {
      try {
        job.message = await run(p);
        for (const s of job.steps) s.state = s.state === 'running' ? 'done' : s.state === 'pending' ? 'skipped' : s.state;
        job.status = 'done';
      } catch (e) {
        job.error = (e as Error).message;
        const cur = job.steps.find(s => s.state === 'running') ?? job.steps.find(s => s.state === 'pending');
        if (cur) cur.state = 'failed';
        job.status = 'failed';
      }
      if (onFinish) { try { await onFinish(); } catch { /* status refresh is best effort */ } }
      job.finishedAt = Date.now();
    })();
    this.active.add(work);
    void work.then(() => this.active.delete(work), () => this.active.delete(work));
    return job;
  }

  get activeCount(): number { return this.active.size; }

  /** Resolves when every running job has finished (used by graceful shutdown). */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.active]);
  }
}
