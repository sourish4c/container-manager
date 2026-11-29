import type { Rules } from './types';

/** The alert types from Settings, shared by the Slack rules card and the webhook filters. */
export const ALERT_TYPES: [keyof Rules, string, string][] = [
  ['disk', 'Disk almost full', 'A host disk reaches the threshold below.'],
  ['stopped', 'Container stopped', 'Stopped or killed outside a UI action.'],
  ['restarted', 'Container restarted', 'Restart by Docker or outside the UI.'],
  ['loop', 'Restart loop', 'Repeated crashes inside the window below.'],
  ['stack', 'Stack down or degraded', 'Some or all services of a compose project stopped.'],
  ['health', 'Unhealthy healthcheck', 'Container healthcheck turns unhealthy.'],
  ['host', 'Host unreachable', 'SSH or Kubernetes API polling fails repeatedly.'],
  ['kube', 'Kubernetes workloads and nodes', 'A workload is down or degraded for 3 minutes, a bare pod keeps failing, or a node is not ready.'],
  ['recovered', 'Recovery messages', 'Post a follow-up when an incident resolves.'],
];
