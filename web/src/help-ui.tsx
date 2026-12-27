import { useState } from 'react';
import { copyText, Icon, useToast } from './ui';

export function HelpApiPage() {
  const [activeTab, setActiveTab] = useState<'docs' | 'api' | 'cli'>('docs');
  const [copied, setCopied] = useState<string | null>(null);
  const toast = useToast();

  const copy = (text: string, id: string) => {
    void copyText(text).then(ok => {
      if (!ok) { toast('Copy failed, select the text manually'); return; }
      setCopied(id);
      setTimeout(() => setCopied(null), 2000);
    });
  };

  const curlAuthExample = [
    '# Option 1: Bearer API token (recommended for automation & scripts)',
    'curl -s -H "Authorization: Bearer cmt_<secret>" http://<HOST>:3100/api/state | jq',
    '',
    '# Option 2: Session cookie (interactive browser login)',
    '# 1. Login and save session cookie',
    'curl -i -X POST http://<HOST>:3100/api/login \\',
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"password": "<YOUR_ADMIN_PASSWORD>"}\' \\',
    '  -c cookies.txt',
    '',
    '# 2. Call authenticated API with cookie',
    'curl -s -b cookies.txt http://<HOST>:3100/api/state | jq',
  ].join('\n');

  const curlRestartExample = [
    '# Using Bearer token (no CSRF header needed):',
    'curl -X POST http://<HOST>:3100/api/containers/<CONTAINER_ID>/action \\',
    '  -H "Authorization: Bearer cmt_<secret>" \\',
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"action": "restart"}\'',
    '',
    '# Using session cookie (requires x-cm-csrf: 1 header):',
    'curl -X POST http://<HOST>:3100/api/containers/<CONTAINER_ID>/action \\',
    '  -H "Content-Type: application/json" -H "x-cm-csrf: 1" \\',
    '  -b cookies.txt -d \'{"action": "restart"}\'',
  ].join('\n');

  const curlUpdateExample = [
    '# Response returns {"ok": true, "jobId": "..."} (HTTP 202)',
    'curl -X POST http://<HOST>:3100/api/containers/<CONTAINER_ID>/action \\',
    '  -H "Authorization: Bearer cmt_<secret>" \\',
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"action": "update", "async": true}\'',
    '',
    '# Follow progress:',
    'curl -H "Authorization: Bearer cmt_<secret>" http://<HOST>:3100/api/jobs/<JOB_ID> | jq',
  ].join('\n');

  const curlBackupExample = [
    '# Snapshot one of the container volumes to a tarball on the host (~/container-manager-backups/)',
    'curl -X POST http://<HOST>:3100/api/containers/<CONTAINER_ID>/volumes/backup \\',
    '  -H "Authorization: Bearer cmt_<secret>" \\',
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"volume": "<VOLUME_NAME>", "pause": true}\'',
  ].join('\n');

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Documentation & Help</h1>
          <p>Complete guide to Container Manager architecture, operational workflows, and REST API reference.</p>
        </div>
      </div>

      <div className="tabs" role="tablist" aria-label="Help sections">
        {([
          ['docs', 'User Guide & Architecture'],
          ['api', 'REST API Reference'],
          ['cli', 'CLI & Automation'],
        ] as const).map(([key, label], index, all) => (
          <button
            key={key}
            id={`help-tab-${key}`}
            type="button"
            role="tab"
            aria-selected={activeTab === key}
            aria-controls={`help-panel-${key}`}
            tabIndex={activeTab === key ? 0 : -1}
            className={`tab ${activeTab === key ? 'active' : ''}`}
            onClick={() => setActiveTab(key)}
            onKeyDown={e => {
              if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
              e.preventDefault();
              const next = all[(index + (e.key === 'ArrowRight' ? 1 : -1) + all.length) % all.length]![0];
              setActiveTab(next);
              document.getElementById(`help-tab-${next}`)?.focus();
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {activeTab === 'docs' && (
        <div className="grid" id="help-panel-docs" role="tabpanel" aria-labelledby="help-tab-docs" style={{ gap: 16 }}>
          {/* Architecture Overview */}
          <div className="card">
            <div className="card-h">
              <h2>What is Container Manager?</h2>
            </div>
            <div className="card-b" style={{ display: 'flex', flexDirection: 'column', gap: 12, lineHeight: 1.6 }}>
              <p style={{ margin: 0 }}>
                <b>Container Manager</b> is a lightweight, agentless management plane for Docker hosts and Kubernetes clusters.
                It connects to remote hosts over SSH, discovers every container, Compose stack, and workload, and provides real-time monitoring, live logs, interactive terminals, volume backups, and image update tracking.
              </p>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12, marginTop: 4 }}>
                <div style={{ background: 'var(--sunken)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border)' }}>
                  <b style={{ color: 'var(--accent)' }}>Agentless Architecture</b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Nothing is installed on your managed servers. Container Manager uses a persistent SSH pool with public-key authentication to run Docker commands and stream events.
                  </p>
                </div>
                <div style={{ background: 'var(--sunken)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border)' }}>
                  <b style={{ color: 'var(--green)' }}>Embedded & Self-Contained</b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Everything resides in a single container with an embedded SQLite database (WAL mode), and encrypted secrets (AES-256-GCM).
                  </p>
                </div>
                <div style={{ background: 'var(--sunken)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border)' }}>
                  <b style={{ color: 'var(--amber)' }}>Real-time Event Stream</b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    UI updates reactively via Server-Sent Events (SSE) bus whenever Docker events occur or asynchronous maintenance jobs complete.
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* Core Feature Capabilities */}
          <div className="card">
            <div className="card-h">
              <h2>Key Capabilities & Navigation</h2>
            </div>
            <div className="card-b" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 14 }}>
                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="activity" s={15} /> Overview & Health
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Central dashboard showing unhealthy stacks, failing workloads, crash restart leaderboards, and fleet-wide CPU & memory trends.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="layers" s={15} /> Compose Stacks & Version History
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Inspect and edit <code>docker-compose.yml</code> files directly with syntax validation, a line diff before saving, and a revision history you can load back into the editor.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="cli" s={15} /> Web Terminal
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Interactive in-browser terminal attached to running containers via WebSocket and SSH pseudo-terminal (<code>/bin/sh</code> or <code>/bin/bash</code>).
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="download" s={15} /> Volume Backups
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Inspect mounted volumes and bind mounts. Create compressed tarball snapshots (optionally pausing the container) in the host's backup directory, then download or delete them. The Backup centre handles scheduled, portable snapshots and restores.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="store" s={15} /> App Catalog
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Install one of 15 curated stacks or single containers with generated secrets and a port-conflict check. Add your own templates, including Dockerfile builds, and duplicate or remove built-in ones.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="archive" s={15} /> Backup Centre &amp; Restore
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Portable snapshots of stacks, containers and volumes with database dumps, plans and cron schedules, retention, encryption keys, local/SFTP/SMB/S3 targets, checksum verification, chunked import and automatic stack/volume restore.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="clock" s={15} /> Schedule Automations
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Schedule start, stop, restart or update actions for one or many stacks and containers on one Docker host. Rules support hourly, daily, weekly and five-field cron schedules in the server timezone, with per-target results, run history and audit entries.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="shield" s={15} /> Self-protection
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Container Manager detects its own container and refuses to stop, restart, update, pause or recreate itself and its Compose stack with <code>409</code> and error code <code>self_update_blocked</code>. Container and stack show a <b>This instance</b> badge and a <b>Self-update blocked</b> warning with a copyable host-side upgrade command; update-available badges stay visible. Backup restores, GC, name collisions and automation targets are guarded too.
                  </p>
                </div>
                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="bell" s={15} /> Webhooks &amp; Notification Channels
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Besides Slack, up to two webhooks receive alerts in Slack, Discord, ntfy, Gotify or a custom JSON template. URLs and headers are encrypted, failures cool down automatically, and a daily digest is available.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="kube" s={15} /> Kubernetes Updates &amp; Cleanup
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Workload Update restarts or pins the new digest and waits for the rollout to finish. Restart, Scale and Delete pod are guarded, and cluster Clean up scans for failed pods, finished jobs, old ReplicaSets and unused node images.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="box" s={15} /> Deploy a single container
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Run one container from an image, or build one from a Dockerfile (Git repository or existing folder, optional pasted Dockerfile, build args) and start it. Ports are checked against the host, host folders hold its data and config, and environment and build-arg values are masked in the log. It is created as a one-service compose project, so it stays editable and updatable.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="plus" s={15} /> Deploy a new stack
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Write a compose file for a Docker host from scratch: upload one, load it from a URL, or type it. The ports it publishes are checked against the host before you start, a conflicting port can be fixed in place with one click, and the deployment runs as a job with its real output.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="cli" s={15} /> Container and host shells
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    A terminal in any running container, and a <b>Cli</b> button on every host and SSH-connected cluster that opens the SSH user's login shell on the machine. Both are session-only, audited on open and close, and never store what you type.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="file" s={15} /> Operational Notes & Runbooks
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Store procedures, passwords and instructions globally, or on a host, a compose stack, a Kubernetes workload or a standalone container, with tags and pin-to-top. Notes follow the stack or workload, so recreating a container or rolling out pods keeps them; one whose target has gone is marked "target gone" and kept until you delete it.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="tag" s={15} /> Tags & Filtering
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Tag hosts, stacks, containers, Kubernetes workloads and backups, and filter each page by tag (kept in the URL). Containers get role suggestions such as <code>db</code>, <code>app</code> or <code>proxy</code>, with one-click <b>Apply suggested tags</b> saved through the API. Hosts/clusters keep their own tag filter.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="bell" s={15} /> Alerts & Maintenance Mutes
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Automated Slack and webhook notifications for crashes, restart loops, degraded stacks, and full disks. Set timed mutes (30m to 7d) during maintenance.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="shield" s={15} /> Audit Log
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Track who performed what action, when, and through which channel (UI or API token), with category filtering and CSV export.
                  </p>
                </div>

                <div>
                  <b style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Icon n="network" s={15} /> Ports in Use
                  </b>
                  <p className="sub" style={{ margin: '4px 0 0' }}>
                    Fleet-wide view of published and configured host ports per Docker host, with automated conflict detection and free port suggestions.
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* Feature details for newer capabilities */}
          <div className="card">
            <div className="card-h">
              <h2>Catalog, Backup Centre, Webhooks and Cluster Updates</h2>
            </div>
            <div className="card-b" style={{ display: 'flex', flexDirection: 'column', gap: 14, lineHeight: 1.6 }}>
              <div>
                <b>App catalog and custom templates</b>
                <p className="sub" style={{ margin: '4px 0 0' }}>
                  The Catalog page lists curated stacks and single containers with variables, generated passwords and a preview of the compose file and <code>.env</code>. Add app turns a compose file, a container image or a Dockerfile build into a reusable template; built-ins can be removed and later restored without touching installed stacks. Installs check ports on the target host and require confirmation for privileged or Docker-socket access. <a href="https://github.com/sourish4c/container-manager/blob/main/docs/app-catalog.md" target="_blank" rel="noreferrer">Read the app catalog guide</a>.
                </p>
              </div>
              <div>
                <b>Backup centre, verification and restore</b>
                <p className="sub" style={{ margin: '4px 0 0' }}>
                  Backups &gt; Overview shows coverage per stack, container and volume; Backups lists snapshots with tags and Verify/Download/Restore actions. Plans run Manual, Daily, Weekly, Every N hours or five-field cron schedules in the server timezone with <code>3L 7D 4W 6M</code> retention. Optional AES-256-GCM keys encrypt archives, and targets cover local folders, SFTP, SMB/NAS and S3-compatible storage. Restore validates the manifest and Compose file first, refuses unsafe services, stages replacements with rollback, and supports explicit <b>Replace</b> for existing folders and volumes. <a href="https://github.com/sourish4c/container-manager/blob/main/docs/backups.md" target="_blank" rel="noreferrer">Read the backup centre guide</a>.
                </p>
              </div>
              <div>
                <b>Schedule automations</b>
                <p className="sub" style={{ margin: '4px 0 0' }}>
                  Automations runs predefined start, stop, restart or update actions for one or more stacks and containers on a Docker host. Schedules support hourly, daily, weekly and five-field cron in the server timezone; runs preflight every target, execute sequentially, keep per-target results and run history, and audit both configuration and actions. Event and webhook triggers are planned for a later release. <a href="https://github.com/sourish4c/container-manager/blob/main/docs/automations.md" target="_blank" rel="noreferrer">Read the automations guide</a>.
                </p>
              </div>
              <div>
                <b>Webhooks and notification routing</b>
                <p className="sub" style={{ margin: '4px 0 0' }}>
                  Settings &gt; Webhooks adds up to two endpoints with their own alert-type filter, optional daily digest and payload template. Choose a Slack-compatible, Discord, ntfy or Gotify format or write a custom JSON template with placeholders; URLs and extra headers are stored encrypted and never shown again. Failures retry briefly and pause the endpoint after repeated errors, and any successful channel marks the incident notified. <a href="https://github.com/sourish4c/container-manager/blob/main/docs/alerts.md#additional-webhooks" target="_blank" rel="noreferrer">Read the webhooks guide</a>.
                </p>
              </div>
              <div>
                <b>Kubernetes workload updates and cleanup</b>
                <p className="sub" style={{ margin: '4px 0 0' }}>
                  A workload with an available image update shows <b>Update</b>: it restarts when the reference is tag-following and the pull policy is <code>Always</code>, otherwise it pins <code>repo:tag@sha256:…</code> in the pod template and waits for the rollout to return to the desired replica count before re-checking the image. Restart, Scale and Delete pod stay available for supported controllers, while Clean up on a cluster holds a read-only scan of failed pods, finished jobs, old ReplicaSets and unused node images. <a href="https://github.com/sourish4c/container-manager/blob/main/docs/kubernetes.md" target="_blank" rel="noreferrer">Read the Kubernetes guide</a>.
                </p>
              </div>
            </div>
          </div>

          {/* Adding Hosts Guide */}
          <div className="card">
            <div className="card-h">
              <h2>Connecting Hosts & Clusters</h2>
            </div>
            <div className="card-b" style={{ display: 'flex', flexDirection: 'column', gap: 12, lineHeight: 1.6 }}>
              <p style={{ margin: 0 }}>
                To manage a Docker host, click <b>Add host</b> in the top navigation bar and authorize Container Manager's public key on your target machine:
              </p>
              <pre
                className="mono"
                style={{
                  margin: 0,
                  background: 'var(--sunken)',
                  border: '1px solid var(--border)',
                  padding: '10px 14px',
                  borderRadius: 8,
                  fontSize: 12,
                }}
              >
                echo 'ssh-ed25519 &lt;KEY_FROM_ADD_HOST_DIALOG&gt; container-manager' &gt;&gt; ~/.ssh/authorized_keys
              </pre>
              <ul style={{ margin: 0, paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <li>Ensure the SSH user belongs to the <code>docker</code> group (<code>sudo usermod -aG docker &lt;user&gt;</code>).</li>
                <li>For Kubernetes clusters, Container Manager can discover clusters automatically over SSH via <code>k3s</code> or <code>kubectl</code>, or via an exported kubeconfig file.</li>
              </ul>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'api' && (
        <div className="grid" id="help-panel-api" role="tabpanel" aria-labelledby="help-tab-api" style={{ gap: 16 }}>
          {/* Authentication Card */}
          <div className="card">
            <div className="card-h">
              <h2>Authentication & Security</h2>
            </div>
            <div className="card-b" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <p style={{ margin: 0 }}>
                <b>Recommended:</b> Authenticate automation, scripts, and webhooks using a Bearer token with the header <code>Authorization: Bearer cmt_&lt;secret&gt;</code>. Bearer tokens do not need the CSRF header. Create and manage tokens in <b>Settings &rarr; API tokens</b>.
              </p>
              <div className="notice" style={{ margin: 0 }}>
                <b>Token scopes and session-only endpoints:</b> <code>read</code> tokens can only use GET/HEAD. <code>write</code> tokens can run normal actions (container, stack and Kubernetes workload actions/updates, notes, mutes, incident resolves, update checks and volume-backup creation <code>POST /api/containers/:id/volumes/backup</code>), but both scopes are refused on session-only routes: token and auth management, webhooks, hosts/clusters/onboarding/deploys, catalog template writes/installs, image builds and checks, compose fetch/read/edit/history, cleanup removals and pod deletion, registry/settings/tag writes, the backup centre <code>/api/backups/...</code>, automations <code>/api/automations/...</code>, database backup/restore, volume-archive download/delete, and terminals.
              </div>
              <p style={{ margin: 0 }}>
                Alternatively, authenticate interactive tools by calling <code>POST /api/login</code> with the admin password to receive an HttpOnly session cookie <code>cm_session</code>. Cookie requests for state-mutating methods (<code>POST</code>, <code>PUT</code>, <code>DELETE</code>) require the <code>x-cm-csrf: 1</code> header.
              </p>
              <div style={{ position: 'relative', marginTop: 4 }}>
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    background: 'var(--sunken)',
                    border: '1px solid var(--border)',
                    padding: '12px 14px',
                    borderRadius: 8,
                    fontSize: 12,
                    lineHeight: 1.6,
                    overflowX: 'auto',
                  }}
                >
                  {curlAuthExample}
                </pre>
                <button
                  className="btn sm"
                  style={{ position: 'absolute', top: 8, right: 8 }}
                  onClick={() => copy(curlAuthExample, 'auth')}
                >
                  {copied === 'auth' ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          </div>

          {/* Endpoints Card */}
          <div className="card">
            <div className="card-h">
              <h2>REST API Endpoints</h2>
            </div>
            <div className="tbl-wrap">
              <table>
                <thead>
                  <tr>
                    <th style={{ width: 80 }}>Method</th>
                    <th style={{ width: 300 }}>Endpoint</th>
                    <th>Description</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/health</td>
                    <td>Healthcheck probe (returns <code>{`{"ok":true}`}</code>, unauthenticated)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/session</td>
                    <td>Whether the current cookie is a signed-in session</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/login</td>
                    <td>Sign in: <code>{`{"password": "..."}`}</code> (rate limited per IP)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/logout</td>
                    <td>Revoke the current session cookie</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/tokens</td>
                    <td>List all API tokens and their metadata (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/tokens</td>
                    <td>Create a new API token: <code>{`{"name": "...", "scope": "read"|"write", "expiresInDays": 90}`}</code> (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/tokens/:id</td>
                    <td>Revoke an API token by ID (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/state</td>
                    <td>Full fleet state: hosts, containers, Compose stacks, incident counts (containers and stacks include an additive <code>self</code> boolean)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts/test</td>
                    <td>Try SSH credentials without saving a host (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts</td>
                    <td>Add a Docker host or a cluster (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge amber">PUT</span> / <span className="badge red">DELETE</span></td>
                    <td className="mono">/api/hosts/:id</td>
                    <td>Edit or remove a host (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts/:id/reset-key, /api/hosts/:id/refresh</td>
                    <td>Reset the pinned SSH host key, poll the host now (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/hosts/:id/history</td>
                    <td>Host load and memory history (<code>?range=</code>)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span> / <span className="badge blue">POST</span></td>
                    <td className="mono">/api/mutes</td>
                    <td>List mutes and maintenance windows; add one</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/mutes/:id</td>
                    <td>Remove a mute or maintenance window</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span> / <span className="badge amber">PUT</span></td>
                    <td className="mono">/api/registries</td>
                    <td>Registry credentials for update checks, one login per registry and optional scope (write is session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/registries/:registry</td>
                    <td>Remove saved credentials for a registry (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/registries/:registry/test</td>
                    <td>Re-verify saved registry credentials through the token endpoint (<code>?scope=</code>; session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/incidents</td>
                    <td>Open and resolved incidents</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/incidents/:id/resolve</td>
                    <td>Resolve an open incident by hand</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/jobs/:id</td>
                    <td>Progress of an async update (kept one hour)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/version</td>
                    <td>Build version, commit and update status</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/version/check</td>
                    <td>Ask the update feed for the latest release now</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/about</td>
                    <td>The About card: build, project links and facts about this instance (Node, uptime, data directory, database size, poll interval)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span> / <span className="badge amber">PUT</span></td>
                    <td className="mono">/api/settings</td>
                    <td>Alert thresholds, rules, Slack and digest settings (write is session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/settings/slack-test</td>
                    <td>Send a Slack test message (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/updates/check</td>
                    <td>Run an image update check now for containers and cluster workloads (<code>{`{"hostId": "..."}`}</code> optional)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/updates/digest</td>
                    <td>Send the daily update digest now (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/ssh/publickey</td>
                    <td>The shared SSH public key to authorize on a host</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/overview</td>
                    <td>Crash restart leaderboard, fleet metrics, and 7-day availability</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/history/fleet</td>
                    <td>Fleet CPU and memory trend (<code>?range=</code>)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/kube</td>
                    <td>Every Kubernetes cluster snapshot (nodes, workloads, pods, workload tags)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/kube/:hostId</td>
                    <td>One cluster snapshot</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/kube/:hostId/workloads/:ns/:kind/:name/action</td>
                    <td>Restart or scale a workload, or update its image (add <code>{`{"async": true}`}</code> to update to get <code>{`202 {jobId}`}</code>)</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/kube/:hostId/pods/:ns/:pod</td>
                    <td>Delete one pod (its controller recreates it; session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/kube/:hostId/pods/:ns/:pod/logs</td>
                    <td>Pod logs (<code>?container=&amp;tail=</code>)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span> / <span className="badge blue">POST</span></td>
                    <td className="mono">/api/kube/:hostId/gc</td>
                    <td>Scan a cluster for junk, or remove picked items as a job (POST removal is session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/containers/:id/action</td>
                    <td>Container control: <code>{`{"action": "start"|"stop"|"restart"|"update"}`}</code>; self returns <code>409 self_update_blocked</code></td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/containers/:id/logs</td>
                    <td>Fetch recent stdout/stderr logs (<code>?tail=200</code>)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/containers/:id/logs/stream</td>
                    <td>Live Server-Sent Events log stream for container</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/containers/:id/history, /api/containers/:id/inspect</td>
                    <td>7-day CPU and memory history (<code>?range=&amp;step=</code>) and container config with secrets redacted</td>
                  </tr>
                  <tr>
                    <td><span className="badge amber">WS</span></td>
                    <td className="mono">/api/containers/:id/terminal</td>
                    <td>Interactive container shell WebSocket stream (<code>?shell=/bin/sh</code>; session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts/:hostId/stacks</td>
                    <td>Create a new compose stack from <code>{'{name, compose, env}'}</code> as a job (session only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts/:hostId/stacks/validate</td>
                    <td>Dry-run a compose file with <code>docker compose config -q</code>, with its ports and free-port suggestions (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts/:hostId/stacks/ports</td>
                    <td>Check the ports a compose file declares, without SSH or writing anything (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts/:hostId/containers</td>
                    <td>Create a single container from <code>{'{name, image, ports, env, mounts, ...}'}</code> as a job (session only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts/:hostId/images</td>
                    <td>Build an image from a Dockerfile as a job, optionally starting it (session only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts/:hostId/images/check</td>
                    <td>Check git, the build directory and folder writability before a build (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts/:hostId/containers/check</td>
                    <td>Check the name, the image on the host and the declared ports before creating (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/compose/fetch</td>
                    <td>Fetch a compose file from an http(s) URL or a GitHub blob link (session only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/backups/overview, /api/backups/inspect, /api/backups/snapshots, /api/backups/plans, /api/backups/runs, /api/backups/runs/:id, /api/backups/targets</td>
                    <td>Backup centre: inventory, source inspection, snapshots, plans, runs and storage targets with tags (target credentials are never returned; all backup-centre routes are session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/backups/run, /api/backups/plans/:id/run, /api/backups/targets/:id/test</td>
                    <td>Start a stack/container/volume snapshot or a plan as a job, or test a backup target (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/backups/plans</td>
                    <td>Create a backup plan (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge amber">PUT</span></td>
                    <td className="mono">/api/backups/plans/:id</td>
                    <td>Edit a backup plan (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/backups/plans/:id</td>
                    <td>Delete a backup plan (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/backups/targets</td>
                    <td>Add a local, SFTP, SMB or S3 backup target (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge amber">PUT</span></td>
                    <td className="mono">/api/backups/targets/:id</td>
                    <td>Edit a backup target (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/backups/targets/:id</td>
                    <td>Delete a backup target (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/backups/snapshots/:id</td>
                    <td>Delete a snapshot from its target (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/backups/snapshots/:id/download</td>
                    <td>Download a snapshot archive through the app (session only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/backups/snapshots/:id/verify, /api/backups/snapshots/:id/restore</td>
                    <td>Verify a snapshot checksum, or restore a stack/volume snapshot to a Docker host; restoring self stack/volume/folder overlap returns <code>409 self_update_blocked</code> (session only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/backups/import, /api/backups/import/:id/finish</td>
                    <td>Import a snapshot archive in chunks and validate its manifest (session only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge amber">PUT</span></td>
                    <td className="mono">/api/backups/import/:id</td>
                    <td>Upload one import chunk (at most 4 MB, <code>?offset=</code>; session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/backups/keys</td>
                    <td>List optional encryption keys (metadata only; key material is never returned)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/backups/keys</td>
                    <td>Create an encryption key (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/backups/keys/:id</td>
                    <td>Delete an unused encryption key (session-only; refused while a plan or snapshot uses it)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/catalog</td>
                    <td>The curated app catalog (stacks and containers) plus custom stack, container and Dockerfile build templates with their variables and risk findings</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/catalog/preview</td>
                    <td>Render a template with <code>{'{templateId, name, values}'}</code>: compose file, masked .env, conflict and risk findings. No host is touched</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts/:hostId/catalog/install</td>
                    <td>Install a template as a job; <code>acceptRisky</code> is required for privileged or Docker socket templates (session only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/catalog/:id</td>
                    <td>One template with its full recipe (built-in or custom), for editing or duplicating</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/catalog/extract</td>
                    <td>Suggest variables from a compose file, ports, mounts and .env text for the Add app dialog</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/catalog/templates</td>
                    <td>Add a custom template to the catalog (session only); password variables never keep a default</td>
                  </tr>
                  <tr>
                    <td><span className="badge amber">PUT</span></td>
                    <td className="mono">/api/catalog/templates/:id</td>
                    <td>Edit a custom template (session only; built-in templates answer 400)</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/catalog/templates/:id</td>
                    <td>Delete a custom template, or hide a built-in one until restored (session only); installed stacks are not touched</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/catalog/templates/:id/restore</td>
                    <td>Bring a removed built-in template back to the catalog (session only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge amber">WS</span></td>
                    <td className="mono">/api/hosts/:id/terminal</td>
                    <td>Shell on the host itself over SSH (Docker hosts and SSH-connected clusters; session only, never a token)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/containers/:id/volumes</td>
                    <td>List mounted volumes and bind mounts</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/containers/:id/volumes/backup</td>
                    <td>Back up one of the container's own mounts: <code>{`{"volume": "...", "pause": true}`}</code>; <code>pause: true</code> on self returns <code>409 self_update_blocked</code>, live backup allowed (allowed for write tokens)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/containers/:id/volumes/backups</td>
                    <td>List volume backup archives on the host (allowed for tokens)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/containers/:id/volumes/backups/:file</td>
                    <td>Download one volume backup archive (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/containers/:id/volumes/backups/:file</td>
                    <td>Delete an archive from the host (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/notes</td>
                    <td>List notes with an <code>orphaned</code> flag (filter with <code>?scope=global|host|stack|workload|container</code>, <code>?targetId=</code>, <code>?q=</code> for title, content and tags)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/notes</td>
                    <td>Create a note: <code>{`{"title": "...", "content": "...", "tags": [...]}`}</code></td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span> / <span className="badge amber">PUT</span> / <span className="badge red">DELETE</span></td>
                    <td className="mono">/api/notes/:id</td>
                    <td>Read, edit or delete one note</td>
                  </tr>
                  <tr>
                    <td><span className="badge amber">PUT</span></td>
                    <td className="mono">/api/tags</td>
                    <td>Set tags for a stack, container, workload, backup plan, target or snapshot: <code>{`{"kind": "stack"|"container"|"workload"|"backup_plan"|"backup_target"|"backup_snapshot", "id": "...", "tags": ["prod"]}`}</code> (session-only; state, kube and backup endpoints return tags)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/stacks/:hostId/:name/action</td>
                    <td>Stack action: <code>{`{"action": "start"|"stop"|"restart"|"update", "async": true, "recreate": true}`}</code>. <code>recreate</code> force-recreates only the services whose image changed; stacks containing this instance return <code>409 self_update_blocked</code></td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/webhooks</td>
                    <td>Extra notification endpoints: masked URLs, format, alert types, last delivery (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/webhooks</td>
                    <td>Add a webhook (max 2): <code>{`{"name": "...", "url": "https://...", "format": "custom"|"slack"|"discord"|"ntfy"|"gotify", "template": "...", "rules": ["stopped"], "digest": false, "enabled": true, "headers": "Authorization: Bearer ..."}`}</code> (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge amber">PUT</span></td>
                    <td className="mono">/api/webhooks/:id</td>
                    <td>Edit a webhook; a blank <code>url</code> or <code>headers</code> keeps the stored value (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/webhooks/:id</td>
                    <td>Remove a webhook (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/webhooks/:id/test</td>
                    <td>Send a test notification now (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts/onboard</td>
                    <td>Install Docker on a new host as a job (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/hosts/onboard/:jobId</td>
                    <td>Read the onboarding job log (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/onboard/:hostId</td>
                    <td>Callback the generated setup script calls with its <code>x-onboard-token</code> header</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/auth/password</td>
                    <td>Change the admin password: <code>{`{"current": "...", "next": "..."}`}</code>. Signs out every other session (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/auth/sessions</td>
                    <td>Sign out every session except this one (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/stacks/:hostId/:name/compose</td>
                    <td>Read stack Compose file and directory (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/stacks/:hostId/:name/compose/history, /api/stacks/:hostId/:name/compose/history/:versionId</td>
                    <td>List saved Compose revisions with SHA-256 hashes and author info, or read one revision (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge amber">PUT</span></td>
                    <td className="mono">/api/stacks/:hostId/:name/compose</td>
                    <td>Save or redeploy Compose file: <code>{`{"mode": "validate"|"save"|"redeploy"}`}</code>; validate/save stay allowed on self stack, redeploy returns <code>409 self_update_blocked</code> (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span> / <span className="badge blue">POST</span></td>
                    <td className="mono">/api/hosts/:id/gc</td>
                    <td>Scan for junk (self excluded), or remove picked items as a job (POST is session-only; explicit self ID returns <code>409 self_update_blocked</code>)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/events</td>
                    <td>List events (<code>?category=</code>, <code>?actor=</code>, <code>?hostId=</code>, <code>?audit=1</code>, <code>?from=</code> and <code>?to=</code> (epoch ms), <code>?q=</code>, <code>?before=</code> (event id, for paging), <code>?limit=</code>)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/events/export.csv</td>
                    <td>Download CSV export of audit log events (up to 50,000)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/audit/actors</td>
                    <td>List distinct actors recorded in the audit log</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/networks</td>
                    <td>Docker networks per host: driver, scope, subnet, gateway, flags, owning compose project, attached containers, and whether the network is unused (<code>?hostId=</code>, <code>?tag=</code>)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/ports</td>
                    <td>Get published/configured ports per host with conflict analysis (<code>?hostId=&amp;tag=</code>)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/ports/free</td>
                    <td>Find available host ports (<code>?hostId=&amp;from=8000&amp;proto=tcp&amp;count=5</code>); only ports used by containers are known, other services on the host are not checked</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/backup</td>
                    <td>Download SQLite database backup snapshot (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/backups</td>
                    <td>List the daily SQLite copies kept on the server</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/backups/:name</td>
                    <td>Download one daily SQLite copy (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/restore</td>
                    <td>Stage an uploaded database restore (session-only, raw bytes)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/automations/runs</td>
                    <td>Automation run history, newest first (<code>?automationId=&amp;status=&amp;limit=&amp;before=</code>) (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/automations/:id/run</td>
                    <td>Run an automation now as a job; returns <code>202 {`{ok, jobId, runId}`}</code> or <code>409 self_update_blocked</code> for an existing self-target rule (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge red">DELETE</span></td>
                    <td className="mono">/api/automations/:id</td>
                    <td>Delete a schedule automation; run history is kept (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge amber">PUT</span></td>
                    <td className="mono">/api/automations/:id</td>
                    <td>Edit a schedule automation rule; omitted fields keep their saved values (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/automations/preview</td>
                    <td>Validate a schedule and return its next run and server timezone without saving (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge blue">POST</span></td>
                    <td className="mono">/api/automations</td>
                    <td>Create a schedule automation rule for stacks and/or containers on one Docker host; self targets return <code>400</code> validation error (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/automations</td>
                    <td>List schedule automation rules with targets, schedule, next run and last result (session-only)</td>
                  </tr>
                  <tr>
                    <td><span className="badge green">GET</span></td>
                    <td className="mono">/api/stream</td>
                    <td>SSE event bus for real-time fleet state synchronization</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'cli' && (
        <div className="grid" id="help-panel-cli" role="tabpanel" aria-labelledby="help-tab-cli" style={{ gap: 16 }}>
          <div className="card">
            <div className="card-h">
              <h2>CLI Automation Recipes</h2>
            </div>
            <div className="card-b" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div>
                <div style={{ fontWeight: 500, marginBottom: 6 }}>1. Restart a Container via curl</div>
                <div style={{ position: 'relative' }}>
                  <pre
                    className="mono"
                    style={{
                      margin: 0,
                      background: 'var(--sunken)',
                      border: '1px solid var(--border)',
                      padding: '10px 14px',
                      borderRadius: 8,
                      fontSize: 12,
                      lineHeight: 1.5,
                      overflowX: 'auto',
                    }}
                  >
                    {curlRestartExample}
                  </pre>
                  <button
                    className="btn sm"
                    style={{ position: 'absolute', top: 6, right: 6 }}
                    onClick={() => copy(curlRestartExample, 'restart')}
                  >
                    {copied === 'restart' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>

              <div>
                <div style={{ fontWeight: 500, marginBottom: 6 }}>2. Trigger Asynchronous Image Update with Job Tracking</div>
                <div style={{ position: 'relative' }}>
                  <pre
                    className="mono"
                    style={{
                      margin: 0,
                      background: 'var(--sunken)',
                      border: '1px solid var(--border)',
                      padding: '10px 14px',
                      borderRadius: 8,
                      fontSize: 12,
                      lineHeight: 1.5,
                      overflowX: 'auto',
                    }}
                  >
                    {curlUpdateExample}
                  </pre>
                  <button
                    className="btn sm"
                    style={{ position: 'absolute', top: 6, right: 6 }}
                    onClick={() => copy(curlUpdateExample, 'update')}
                  >
                    {copied === 'update' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>

              <div>
                <div style={{ fontWeight: 500, marginBottom: 6 }}>3. Trigger Volume Backup to Host Storage</div>
                <div style={{ position: 'relative' }}>
                  <pre
                    className="mono"
                    style={{
                      margin: 0,
                      background: 'var(--sunken)',
                      border: '1px solid var(--border)',
                      padding: '10px 14px',
                      borderRadius: 8,
                      fontSize: 12,
                      lineHeight: 1.5,
                      overflowX: 'auto',
                    }}
                  >
                    {curlBackupExample}
                  </pre>
                  <button
                    className="btn sm"
                    style={{ position: 'absolute', top: 6, right: 6 }}
                    onClick={() => copy(curlBackupExample, 'backup')}
                  >
                    {copied === 'backup' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
