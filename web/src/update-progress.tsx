import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from './api';
import { Icon, Modal, useToast } from './ui';

import type { JobStarted } from './types';
interface Job {
  id: string; title: string; status: 'running' | 'done' | 'failed';
  steps: { label: string; state: 'pending' | 'running' | 'done' | 'failed' | 'skipped' }[];
  lines: string[]; message: string | null; error: string | null; startedAt: number; finishedAt: number | null;
}

const mark = (s: Job['steps'][number]['state']) => s === 'done' ? <span style={{ color: 'var(--green)' }}><Icon n="check" s={14} /></span>
  : s === 'failed' ? <span style={{ color: 'var(--red)' }}><Icon n="x" s={14} /></span>
  : s === 'running' ? <span className="spinner" aria-label="running" /> : s === 'skipped' ? <span className="faint" title="Not needed">&ndash;</span> : <span className="faint">&bull;</span>;

const secs = (ms: number) => (ms < 60000 ? `${Math.max(0, Math.round(ms / 1000))} s` : `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`);

function ProgressModal({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const qc = useQueryClient(); const toast = useToast();
  const [now, setNow] = useState(Date.now());
  const q = useQuery({
    queryKey: ['job', jobId], queryFn: () => api<Job>(`/api/jobs/${jobId}`),
    refetchInterval: q => (q.state.status === 'error' || (q.state.data && q.state.data.status !== 'running') ? false : 1000), retry: false,
  });
  const job = q.data;
  const done = job && job.status !== 'running';
  const log = useRef<HTMLPreElement>(null);
  const told = useRef(false);
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [job?.lines.length]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!job || job.status === 'running' || told.current) return;
    told.current = true;
    void qc.invalidateQueries();
    toast(job.status === 'done' ? `${job.title}: ${job.message ?? 'done'}` : `${job.title} failed: ${job.error ?? 'unknown error'}`);
  }, [job, qc, toast]);

  return (
    <Modal title={job?.title ?? 'Job'} onClose={onClose} wide footer={<button className={`btn ${done || q.isError ? 'primary' : ''}`} onClick={onClose}>{done || q.isError ? 'Close' : 'Hide (keeps running)'}</button>}>
      {q.isError && <div className="notice" style={{ background: 'var(--red-soft)', color: 'var(--red)' }}>Lost track of this job ({(q.error as Error).message}). Check Events or run history for the outcome.</div>}
      {!job && !q.isError && <div className="muted">Starting...</div>}
      {job && <>
        <ol className="steps">{job.steps.map((s, i) => <li key={`${i}:${s.label}`} className={s.state}>{mark(s.state)}<span>{s.label}</span></li>)}</ol>
        <div className="sub" style={{ margin: '10px 0 6px' }}>{done ? `${job.status === 'done' ? 'Finished' : 'Stopped'} after ${secs((job.finishedAt ?? now) - job.startedAt)}` : `Running for ${secs(now - job.startedAt)}`}</div>
        {job.lines.length > 0 && <pre ref={log} className="log mono" style={{ maxHeight: 220, fontSize: 11.5, margin: 0 }}>{job.lines.slice(-200).join('\n')}</pre>}
        {job.status === 'done' && <div className="notice" style={{ background: 'var(--green-soft)', color: 'var(--green)' }}>{job.message}</div>}
        {job.status === 'failed' && <div className="notice" style={{ background: 'var(--red-soft)', color: 'var(--red)' }}>{job.error}</div>}
      </>}
    </Modal>
  );
}

// The open job lives outside any component: a container update recreates the container, which can unmount the panel that started it.
let currentJob: string | null = null;
const listeners = new Set<() => void>();
const setCurrent = (id: string | null) => { currentJob = id; listeners.forEach(l => l()); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** Opens the progress window for a job started elsewhere (for example the clean-up). */
export const showJob = (id: string) => setCurrent(id);

/** Mounted once in the app shell. */
export function UpdateJobHost() {
  const id = useSyncExternalStore(subscribe, () => currentJob);
  return id ? <ProgressModal key={id} jobId={id} onClose={() => setCurrent(null)} /> : null;
}

/** Starts an update as a background job on the server and shows its live progress. */
export function useUpdateJob(path: string) {
  const [starting, setStarting] = useState(false);
  const toast = useToast();
  const start = async (opts: { recreate?: boolean } = {}) => {
    setStarting(true);
    try { setCurrent((await api<JobStarted>(path, { method: 'POST', body: { action: 'update', async: true, ...(opts.recreate ? { recreate: true } : {}) } })).jobId); }
    catch (e) { toast(`Update failed to start - ${(e as Error).message}`); }
    finally { setStarting(false); }
  };
  return { start, starting };
}
