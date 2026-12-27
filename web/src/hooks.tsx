import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import type { AppState, AutomationRunsResponse, AutomationView, BackupOverview, EventRow, Incident, MuteRow, OverviewExtras, RegistryRow, Settings } from './types';

export const useAppState = () => useQuery({ queryKey: ['state'], queryFn: () => api<AppState>('/api/state'), refetchInterval: 120000 }); // SSE pushes changes; the interval is only a fallback if the stream drops
export const useIncidents = (state: 'open' | 'resolved' | 'all') =>
  useQuery({ queryKey: ['incidents', state], queryFn: () => api<Incident[]>(`/api/incidents?state=${state}`), refetchInterval: 120000 });
export const useEvents = (limit = 100, hostId?: string, tag?: string) => useQuery({ queryKey: ['events', limit, hostId ?? 'all', tag ?? ''], queryFn: () => api<EventRow[]>(`/api/events?limit=${limit}${hostId ? `&hostId=${encodeURIComponent(hostId)}` : ''}${tag ? `&tag=${encodeURIComponent(tag)}` : ''}`), refetchInterval: 120000 });
export const useMutes = () => useQuery({ queryKey: ['mutes'], queryFn: () => api<MuteRow[]>('/api/mutes'), refetchInterval: 120000 });
export const useRegistries = () => useQuery({ queryKey: ['registries'], queryFn: () => api<RegistryRow[]>('/api/registries') });
export const useOverviewExtras = () => useQuery({ queryKey: ['overview'], queryFn: () => api<OverviewExtras>('/api/overview'), refetchInterval: 120000 });
export const useBackupOverview = () => useQuery({ queryKey: ['backups', 'overview'], queryFn: () => api<BackupOverview>('/api/backups/overview'), refetchInterval: 120000 });
export const useSettings = () => useQuery({ queryKey: ['settings'], queryFn: () => api<Settings>('/api/settings') });
export const useAutomations = () => useQuery({ queryKey: ['automations'], queryFn: () => api<AutomationView[]>('/api/automations'), refetchInterval: 120000 });
export const useAutomationRuns = (automationId: string, status: string) => useQuery({
  queryKey: ['automations', 'runs', automationId, status],
  queryFn: () => {
    const p = new URLSearchParams();
    if (automationId) p.set('automationId', automationId);
    if (status) p.set('status', status);
    return api<AutomationRunsResponse>(`/api/automations/runs?${p.toString()}`);
  },
  refetchInterval: 120000,
});

/** Live updates: the server pushes "changed"; refetch everything except settings. */
export function useLiveUpdates(): void {
  const qc = useQueryClient();
  useEffect(() => {
    const es = new EventSource('/api/stream');
    const on = () => {
      for (const k of ['state', 'incidents', 'events', 'mutes', 'kube', 'overview', 'ports', 'backups', 'notes', 'automations']) void qc.invalidateQueries({ queryKey: [k] });
    };
    es.addEventListener('changed', on);
    return () => es.close();
  }, [qc]);
}

/** Which container's detail panel is open. */
const PanelCtx = createContext<{ id: string | null; open: (id: string) => void; close: () => void }>({ id: null, open: () => {}, close: () => {} });
export const usePanel = () => useContext(PanelCtx);
export function PanelProvider({ children }: { children: ReactNode }) {
  const [id, setId] = useState<string | null>(null);
  return <PanelCtx.Provider value={{ id, open: setId, close: () => setId(null) }}>{children}</PanelCtx.Provider>;
}
