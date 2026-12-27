import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from './api';
import { ErrorNotice, Icon, useConfirm, useToast } from './ui';
import { showJob } from './update-progress';

import type { OkResult, VolumeBackupStart, VolumeItem } from './types';
export function ContainerVolumesSection({ containerId, containerName, isSelf = false }: { containerId: string; containerName: string; isSelf?: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [pause, setPause] = useState(!isSelf);
  const effectivePause = isSelf ? false : pause;

  const volsQ = useQuery({
    queryKey: ['container-volumes', containerId],
    queryFn: () => api<VolumeItem[]>(`/api/containers/${encodeURIComponent(containerId)}/volumes`),
  });

  const backupsQ = useQuery({
    queryKey: ['container-volume-backups', containerId],
    queryFn: () => api<Array<{ filename: string; size: string; date: string }>>(`/api/containers/${encodeURIComponent(containerId)}/volumes/backups`),
    refetchInterval: 8000, // a backup runs as a job; pick up the new archive when it lands
  });

  const backupMut = useMutation({
    mutationFn: (volume: string) =>
      api<VolumeBackupStart>(`/api/containers/${encodeURIComponent(containerId)}/volumes/backup`, {
        method: 'POST',
        body: { volume, pause: effectivePause },
      }),
    onSuccess: (data) => {
      toast('Volume backup job started');
      showJob(data.jobId);
      qc.invalidateQueries({ queryKey: ['container-volume-backups', containerId] });
    },
    onError: (e: Error) => toast(`Backup failed: ${e.message}`),
  });

  const delMut = useMutation({
    mutationFn: (file: string) => api<OkResult>(`/api/containers/${encodeURIComponent(containerId)}/volumes/backups/${encodeURIComponent(file)}`, { method: 'DELETE' }),
    onSuccess: () => { toast('Archive deleted'); qc.invalidateQueries({ queryKey: ['container-volume-backups', containerId] }); },
    onError: (e: Error) => toast(`Delete failed: ${e.message}`),
  });

  const handleDelete = async (file: string) => {
    if (await confirm({ title: 'Delete archive', danger: true, ok: 'Delete', body: <>Delete <b className="mono">{file}</b> from the host? This cannot be undone.</> })) delMut.mutate(file);
  };

  const handleBackup = async (volTarget: string) => {
    if (
      !(await confirm({
        title: 'Backup volume',
        ok: 'Start backup',
        body: (
          <>
            Create a compressed tarball of volume <b className="mono">{volTarget}</b>?
            {effectivePause && ' The container will be briefly paused during archiving to ensure data consistency.'}
          </>
        ),
      }))
    )
      return;

    backupMut.mutate(volTarget);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div>
        <h4 style={{ margin: '0 0 8px' }}>Mounted Volumes & Binds</h4>
        {volsQ.isError ? (
          <ErrorNotice message={(volsQ.error as Error | null)?.message} onRetry={() => void volsQ.refetch()} />
        ) : volsQ.isLoading ? (
          <div className="muted">Inspecting mounts...</div>
        ) : (volsQ.data?.length ?? 0) === 0 ? (
          <div className="muted">No volumes or bind mounts attached to this container.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {volsQ.data?.map((v, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 8 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className={`badge ${v.type === 'volume' ? 'plain' : 'gray'}`}>{v.type}</span>
                    {!v.rw && <span className="badge gray">read-only</span>}
                    <span className="mono" style={{ fontSize: 13, wordBreak: 'break-all' }}>{v.destination}</span>
                  </div>
                  <div className="mono sub" style={{ marginTop: 4, wordBreak: 'break-all' }}>{v.name}</div>
                </div>
                <button
                  className="btn sm"
                  disabled={backupMut.isPending}
                  onClick={() => handleBackup(v.type === 'volume' ? v.name : v.source)}
                  title="Create backup archive"
                >
                  <Icon n="box" s={13} /> Backup
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: isSelf ? 'not-allowed' : 'pointer' }}>
          <input type="checkbox" disabled={isSelf} checked={effectivePause} onChange={e => setPause(e.target.checked)} />
          <span>Briefly pause container during backup for data integrity</span>
        </label>
        {isSelf && <div className="sub" style={{ color: 'var(--amber)' }}>Container Manager cannot pause its own container; backups run live.</div>}
      </div>

      <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
        <h4 style={{ margin: '0 0 8px' }}>Saved volume backups on host (~/container-manager-backups, last 5 kept per container)</h4>
        {backupsQ.isError ? (
          <ErrorNotice message={(backupsQ.error as Error | null)?.message} onRetry={() => void backupsQ.refetch()} />
        ) : backupsQ.isLoading ? (
          <div className="muted">Loading backups...</div>
        ) : (backupsQ.data?.length ?? 0) === 0 ? (
          <div className="muted">No volume backups found on host yet.</div>
        ) : (
          <div style={{ overflowX: 'auto' }}><table style={{ width: '100%', fontSize: 13 }}>
            <thead>
              <tr>
                <th>Filename</th>
                <th>Size</th>
                <th>Date</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {backupsQ.data?.map((b, i) => (
                <tr key={i}>
                  <td className="mono">{b.filename}</td>
                  <td className="mono">{b.size}</td>
                  <td className="muted">{b.date}</td>
                  <td className="r" style={{ whiteSpace: 'nowrap' }}>
                    <a className="btn sm" href={`/api/containers/${encodeURIComponent(containerId)}/volumes/backups/${encodeURIComponent(b.filename)}`} download>Download</a>{' '}
                    <button className="btn sm" disabled={delMut.isPending} onClick={() => handleDelete(b.filename)}>Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>
    </div>
  );
}
