export interface Host {
  id: string; name: string; address: string; sshPort: number; sshUser: string; authMethod: string; status: 'online' | 'offline' | 'error' | 'unknown';
  orchestrator: 'docker' | 'swarm' | 'kubernetes'; dockerVersion: string | null; compose: string | null; lastPolledAt: number | null; lastError: string | null;
  cpu: number | null; mem: number | null; containerCount: number; runningCount: number; hostKey: string | null; onboarding: { command: string } | null; tags: string[]; connType: 'ssh' | 'kubeconfig'; createdAt: number;
  disk: { pct: number; used: number; total: number; mount: string } | null;
  dockerDf: { images: number; imagesReclaimable: number; containers: number; volumes: number; volumesReclaimable: number; buildCache: number; buildCacheReclaimable: number } | null;
}
export interface Container {
  id: string; hostId: string; hostName: string; name: string; image: string; state: string; statusText: string; health: string | null; exitCode: number;
  oomKilled: boolean; restartCount: number; restartPolicy: string; ports: string[]; volumes: string[]; networks: string[]; stack: string | null; service: string | null; tags: string[];
  cpu: number; memBytes: number; memLimit: number; startedAt: string; manualStop: boolean; trackedRunning: boolean;
  updateState: UpdateState | null; updateCheckedAt: number | null; updateError: string | null; localDigest: string | null; remoteDigest: string | null;
  self: boolean;
}
export type UpdateState = 'up-to-date' | 'update-available' | 'recreate-needed' | 'pinned' | 'local' | 'unknown';
export const hasUpdate = (c: { updateState: UpdateState | null }) => c.updateState === 'update-available' || c.updateState === 'recreate-needed';
export interface Stack { key: string; hostId: string; hostName: string; name: string; containerIds: string[]; running: number; total: number; status: 'healthy' | 'degraded' | 'down'; tags: string[]; self: boolean }
export interface AppState { hosts: Host[]; containers: Container[]; stacks: Stack[]; openIncidents: number; intervalSec: number; updatesCheckedAt: number | null; updatesChecking: boolean }
export interface Incident {
  muted: boolean;
  id: number; severity: 'critical' | 'warning' | 'info'; type: string; target: string; hostId: string | null; hostName: string | null; stack: string | null;
  summary: string; state: 'open' | 'resolved'; openedAt: number; resolvedAt: number | null; resolvedBy: string | null; notified: boolean;
}
export interface EventRow { id: number; ts: number; hostId: string | null; hostName: string | null; type: string; target: string; message: string; actor?: string | null; category?: string | null }
export interface Rules { kube: boolean; stopped: boolean; restarted: boolean; loop: boolean; stack: boolean; health: boolean; host: boolean; recovered: boolean; disk: boolean }
export interface Settings { digest: { enabled: boolean; hour: number }; timezone: string; slackConfigured: boolean; webhookHint: string | null; slackEnabled: boolean; rules: Rules; loopN: number; loopMin: number; remindMin: number; diskPct: number; password: { source: 'generated' | 'settings'; changedAt: number | null } }
export interface OnboardPlan { action: 'none' | 'install' | 'start' | 'group' | 'compose'; privilege: 'root' | 'sudo' | 'none'; os: string; user: string; home: string; blocker: string | null; steps: string[]; canAutoInstall: boolean; canPrepareScript: boolean; script: string | null }
export interface TestResult { ok: boolean; steps: { name: string; ok: boolean; detail?: string }[]; onboarding?: OnboardPlan | null }
export interface ComposeFile { path: string; content: string; hash: string; size: number; writable: boolean }
export interface NoteItem {
  id: string;
  scope: string;
  targetId: string | null;
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  /** The stack, workload, container or host the note points at is no longer in the last snapshot. */
  orphaned?: boolean;
}
export interface KubeNode { name: string; ready: boolean; reason: string; roles: string[]; version: string; pressure: string[] }
export interface KubeContainer { name: string; image: string; ready: boolean; restarts: number; state: string; reason: string }
export interface KubePod { ns: string; name: string; ownerKind: string | null; owner: string | null; node: string; phase: string; ready: number; total: number; restarts: number; reason: string; containers: KubeContainer[]; created: number; cpu: number; mem: number }
export interface KubeWorkload {
  ns: string; kind: 'Deployment' | 'StatefulSet' | 'DaemonSet'; name: string; desired: number; ready: number; updated: number; available: number;
  images: string[]; created: number; status: 'healthy' | 'degraded' | 'down' | 'scaled-down'; tags: string[];
  /** Worst state among the images in the pod template; null until the images have been checked. */
  updateState: UpdateState | null; updateCheckedAt: number | null; updateError: string | null;
}
export interface KubeData { nodes: KubeNode[]; workloads: KubeWorkload[]; pods: KubePod[] }
export interface MuteRow { id: number; scope: 'host' | 'stack' | 'container'; hostId: string; hostName?: string; target: string | null; reason: string; startsAt: number; endsAt: number; createdAt: number }
export interface RegistryRow { registry: string; scope: string; username: string; updatedAt: number }
export interface Point { t: number; cpu: number; mem: number }
export interface OverviewExtras {
  crashes: { hostId: string; hostName: string; name: string; count: number; lastAt: number }[];
  availability: { hostId: string; hostName: string; windowMs: number; downMs: number; incidents: number; pct: number | null }[];
}

export type GcGroup = 'dangling-image' | 'build-cache' | 'stopped-container' | 'unused-image' | 'unused-volume' | 'failed-pod' | 'finished-job' | 'old-replicaset' | 'node-dangling-image' | 'node-unused-image';
export interface GcItem { kind: 'image' | 'container' | 'volume' | 'cache' | 'pod' | 'job' | 'replicaset'; id: string; name: string; group: GcGroup; risk: 'low' | 'medium' | 'high'; preselected: boolean; size: number | null; createdAt: number | null; reason: string; refs?: string[]; detail?: string; anonymous?: boolean }
export interface GcScan { hostId: string; scannedAt: number; items: GcItem[]; minContainerAgeDays: number; totals: Record<GcGroup, { count: number; size: number }>; disk: { pct: number; used: number; total: number; mount: string } | null; notes: string[] }

/* ---- feature response shapes ---- */
export interface VersionInfo {
  build: { version: string; commit: string; date: string };
  enabled: boolean; checkedAt: number | null; latest: string | null;
  updateAvailable: boolean; releaseUrl: string | null; changelogUrl: string | null;
}
export interface ProjectLinks {
  repo: string; site: string | null; docs: string; api: string | null; image: string | null;
  releases: string; changelog: string; issues: string | null; discussions: string | null;
  license: string | null; security: string | null;
}
export interface AboutInfo {
  build: VersionInfo['build'];
  links: ProjectLinks | null;
  runtime: {
    node: string; uptimeSec: number; dataDir: string; dbBytes: number; backups: number;
    publicUrl: string | null; pollIntervalSec: number; tz: string;
  };
}
export interface BackupList { keep: number; files: { name: string; size: number; mtime: number }[] }
export type BackupSourceKind = 'stack' | 'container' | 'volume';
export interface BackupSourceRef { kind: BackupSourceKind; hostId: string; name: string }
export interface BackupVolumeEntry {
  key: string; type: 'volume' | 'bind'; name: string; source: string; destination: string;
  usedBy: string[]; anonymous: boolean; insideStackFolder: boolean; selectable: boolean;
  excludedReason?: string; defaultSelected: boolean;
}
export interface BackupDbEntry { service: string; container: string; engine: string; image: string; supported: boolean; reason?: string }
export interface BackupStackFolder { path: string; exists: boolean; usable: boolean; reason?: string }
export interface BackupTargetView {
  id: string; name: string; kind: 'local' | 'sftp' | 'smb' | 's3'; location: string;
  hostId: string | null; hostName: string | null; path: string | null;
  host: string | null; port: number | null; username: string | null; authMethod: 'sharedKey' | 'password' | null; hostKey: string | null;
  server: string | null; share: string | null; subfolder: string | null; domain: string | null;
  endpoint: string | null; region: string | null; bucket: string | null; prefix: string | null; accessKeyId: string | null; pathStyle: boolean | null;
  hasSecret: boolean; isDefault: boolean; lastTestAt: number | null; lastTestOk: boolean | null; lastTestError: string | null;
  tags: string[]; createdAt: number; updatedAt: number;
}
export interface BackupInspection {
  source: BackupSourceRef; hostId: string; hostName: string; sourceKey: string;
  containers: { name: string; service: string; image: string; digest: string; state: string }[];
  stackFolder: BackupStackFolder | null; volumes: BackupVolumeEntry[]; databases: BackupDbEntry[];
  targets: BackupTargetView[]; defaultTargetId: string | null; running: string[];
}
export interface BackupOptionsView {
  volumes: boolean; anonymous: boolean; binds: string[]; volumeKeys?: string[];
  stackFolder: boolean; config: boolean; dbDumps: boolean; dbRaw: boolean; dbs?: string[];
  pause: boolean; pauseOthers: boolean;
}
export interface BackupScheduleView { kind: 'manual' | 'hourly' | 'daily' | 'weekly' | 'cron'; intervalHours?: number; hour?: number; minute?: number; weekday?: number; cron?: string }
export interface BackupKeyView { id: string; name: string; fingerprint: string; createdAt: number; plans: number; snapshots: number }
export interface BackupRetentionView { latest: number; daily: number; weekly: number; monthly: number }
export interface BackupSnapshotView {
  id: string; targetId: string; targetName: string | null; targetKind: string | null; runId: string; planId: string | null; planName: string | null;
  sourceKind: BackupSourceKind; hostId: string; hostName: string; sourceName: string;
  keyId: string | null; keyName: string | null; origin: 'backup' | 'import'; verifiedAt: number | null; verifyError: string | null; retention?: string[];
  createdAt: number; finishedAt: number | null; status: string; sizeBytes: number; checksum: string | null;
  warnings: string[]; manifest: { containerCount?: number; volumes?: unknown[]; databases?: unknown[]; stackFolder?: string | null }; tags: string[];
}
export interface BackupPlanView {
  id: string; name: string; targetId: string; targetName: string | null; keyId: string | null; keyName: string | null; items: BackupSourceRef[]; options: BackupOptionsView;
  schedule: BackupScheduleView; retention: BackupRetentionView; retentionLabel: string; enabled: boolean;
  nextRunAt: number | null; lastRunAt: number | null; lastRunStatus: string | null; tags: string[]; createdAt: number; updatedAt: number;
}
export interface BackupRunView {
  id: string; planId: string | null; planName: string | null; trigger: string; targetId: string; targetName: string | null;
  contents: { kind: BackupSourceKind; hostId: string; hostName: string; name: string }[];
  status: string; startedAt: number; finishedAt: number | null; sizeBytes: number; snapshotIds: string[];
  warnings: string[]; error: string | null; log: string[]; actor: string | null;
}
export interface BackupOverviewItem {
  key: string; kind: BackupSourceKind; hostId: string; hostName: string; name: string; usedBy: string[];
  lastBackupAt: number | null; lastStatus: string | null; planNames: string[]; targetName: string | null;
  lastSize: number | null; backupCount: number; state: 'protected' | 'unprotected' | 'failing' | 'stale';
}
export interface BackupOverview {
  overview: BackupOverviewItem[];
  counts: { snapshots: number; plans: number; runs: number; targets: number; all: number; withBackups: number; unprotected: number; failing: number; stale: number };
}
export type AutomationAction = 'start' | 'stop' | 'restart' | 'update';
export type AutomationTargetKind = 'stack' | 'container';
export interface AutomationTarget { kind: AutomationTargetKind; name: string }
export type AutomationScheduleKind = 'hourly' | 'daily' | 'weekly' | 'cron';
export interface AutomationScheduleView { kind: AutomationScheduleKind; intervalHours?: number; hour?: number; minute?: number; weekday?: number; cron?: string }
export interface AutomationView {
  id: string; name: string; enabled: boolean; triggerKind: 'schedule';
  hostId: string; hostName: string | null; hostStatus: string | null; hostMissing: boolean;
  targets: AutomationTarget[]; action: AutomationAction; updateRecreate: boolean;
  schedule: AutomationScheduleView; nextRunAt: number | null; lastRunAt: number | null; lastRunStatus: string | null;
  createdBy: string | null; createdAt: number; updatedAt: number;
}
export interface AutomationTargetResult { kind: AutomationTargetKind; name: string; status: 'succeeded' | 'failed' | 'skipped'; message: string }
export interface AutomationRunView {
  id: string; automationId: string | null; automationName: string; trigger: 'schedule' | 'manual';
  hostId: string; hostName: string; targets: AutomationTarget[]; action: AutomationAction; updateRecreate: boolean;
  results: AutomationTargetResult[]; status: 'running' | 'succeeded' | 'partial' | 'failed' | 'skipped';
  startedAt: number; finishedAt: number | null; durationMs: number | null; error: string | null; actor: string | null;
}
export interface AutomationRunsResponse { runs: AutomationRunView[]; hasMore: boolean; nextBefore: string | null }
export interface AutomationPreview { ok: boolean; schedule?: AutomationScheduleView; nextRunAt?: number; timezone?: string }

export interface ApiTokenItem {
  id: string; name: string; prefix: string; scope: 'read' | 'write'; createdAt: number; lastUsedAt: number | null;
  expiresAt: number | null; revokedAt: number | null; status: 'active' | 'expired' | 'revoked';
}
export interface JobState { status: 'running' | 'done' | 'failed'; lines: string[]; error: string | null; hostId: string | null }
export interface NetContainer { id: string; name: string; stack: string | null; state: string }
export interface NetworkRow {
  id: string; name: string; driver: string; scope: string; created: string | null; subnet: string; gateway: string;
  internal: boolean; attachable: boolean; ingress: boolean; ipv6: boolean; composeProject: string | null;
  isDefault: boolean; unused: boolean; containers: NetContainer[]; scannedAt: number;
}
export interface HostNetworkData { hostId: string; hostName: string; networks: NetworkRow[] }
export interface NetworksResponse { hosts: HostNetworkData[]; networkCount: number; unusedCount: number }
export interface PortContainer { id: string; name: string; stack: string | null; state: string }
export interface PortEntry { proto: 'tcp' | 'udp' | 'sctp'; hostPort: number; hostIp: string; container: PortContainer; containerPort: number; active: boolean }
export interface Conflict { hostId: string; proto: 'tcp' | 'udp' | 'sctp'; hostPort: number; kind: 'will-fail-to-start' | 'latent' | 'duplicate-active'; containers: PortContainer[]; explanation: string }
export interface HostPortData { hostId: string; hostName: string; ports: PortEntry[]; conflicts: Conflict[] }
export interface PortsResponse { hosts: HostPortData[]; conflictCount: number }
export interface FreePortsResponse { ports: number[]; note: string }
export interface VolumeItem { name: string; source: string; destination: string; rw: boolean; type: 'volume' | 'bind' }
export type WebhookFormat = 'custom' | 'slack' | 'discord' | 'ntfy' | 'gotify';
export interface WebhookItem {
  id: string; name: string; urlHint: string; format: WebhookFormat; template: string; rules: string[]; digest: boolean; enabled: boolean;
  createdAt: number; lastSentAt: number | null; lastStatus: number | null; lastError: string | null; headerNames: string[];
  failCount: number; pausedUntil: number | null;
}
export interface WebhooksResponse { max: number; formats: WebhookFormat[]; defaultTemplate: string; items: WebhookItem[] }
export type ClusterData = KubeData & { hostId: string };
export interface ClusterList { clusters: ClusterData[] }
export interface KubeAll { clusters: ClusterData[] }

/* ---- small result shapes, one per endpoint response ---- */
export interface SessionInfo { authenticated: boolean }
export interface ActionMessage { message: string }
export interface OkResult { ok: boolean }
export interface JobStarted { jobId: string }
export interface HostCreated { id: string }
export interface PublicKey { publicKey: string | null }
export interface ContainerInspect { env: string[]; cmd: string[]; entrypoint: string[]; workingDir: string; user: string }
export interface UpdateCheckSummary { checked: number; updates: number; recreate: number; unknown: number }
export interface DigestResult { sent: boolean; count: number }
export interface KubeLogs { text: string }
export interface ComposeRead { files: ComposeFile[]; workingDir: string }
export interface ComposeVersion { content: string; file_path: string }
export interface ComposeSaveResult { message: string; redeployed: boolean }
export interface OnboardStatus { status: JobState['status']; lines: string[]; next: number; error: string | null; hostId: string | null }
export interface OnboardPrepared { path: string; command: string }
export interface VolumeBackupStart { ok: boolean; jobId: string }
export interface TokenCreated extends ApiTokenItem { token: string }
export interface PasswordChangeResult { ok: boolean; changedAt: number; revoked: number }
export interface SessionsResult { revoked: number }

export interface StackPortState {
  port: number;
  endPort: number;
  proto: 'tcp' | 'udp' | 'sctp';
  status: 'free' | 'latent' | 'conflict';
  heldBy: string | null;
  replaceable: boolean;
  start: number;
  end: number;
}
export interface StackPorts { ports: StackPortState[]; freePorts: number[]; error: string | null }
export interface StackValidate extends StackPorts { ok: boolean; output: string }
export interface ComposeFetch { text: string; resolvedUrl: string }

export interface ContainerCheck {
  nameTaken: boolean;
  imagePresent: boolean | null;
  ports: StackPortState[];
  freePorts: number[];
  output: string;
}

export interface ContainerCheckWithFolders extends ContainerCheck { folders: { path: string; writable: boolean }[] }
export interface BuildCheck {
  git: boolean;
  dirExists: boolean;
  isRepo: boolean;
  writable: boolean;
  hasDockerfile: boolean;
  folders: { path: string; writable: boolean }[];
}

/* ---- app catalog ---- */
export type CatalogKind = 'stack' | 'container' | 'build';
export type CatalogVariableType = 'text' | 'port' | 'path' | 'password';
export interface CatalogVariable {
  key: string; label: string; type: CatalogVariableType;
  default: string; required: boolean; generate: boolean; help: string;
}
export interface CatalogFinding { kind: string; service: string | null; detail: string; label: string; severe: boolean }
export interface CatalogMount { host: string; container: string; ro?: boolean }
export interface CatalogTemplate {
  id: string; name: string; kind: CatalogKind; category: string; description: string; version: string;
  home: string | null; notes: string | null; variables: CatalogVariable[]; services: number | null;
  image: string | null; repo: string | null; findings: CatalogFinding[]; risky: boolean; icon?: string;
  /** true for the templates that ship with the image, false for the ones added with Add app. */
  builtin?: boolean;
  /* full recipe, returned by GET /api/catalog/:id (the list endpoint leaves these out) */
  compose?: string; env?: string; ports?: string; mounts?: CatalogMount[]; restart?: string;
  ref?: string; subdir?: string; dockerfile?: string; buildArgs?: Record<string, string>;
}
export interface CatalogList { schema: number; templates: CatalogTemplate[]; hidden?: CatalogTemplate[] }
export interface CatalogPreview {
  kind: CatalogKind; name: string; compose: string; env: string;
  findings: CatalogFinding[]; notes: string | null; recipe: string | null;
}
