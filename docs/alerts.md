# Monitoring and alerts

What fires an alert and what does not, the mutes and maintenance windows that silence it, the daily digest, and the extra webhook endpoints beside Slack.

[Back to the README](../README.md)

| Alert | Fires when | Severity |
|---|---|---|
| Container stopped | A container that was running exits without a UI action | critical if exit code is non-zero, else warning |
| Restart loop | N crashes within M minutes (default 3 in 5) | critical |
| Stack down | All services of a stack with two or more services stopped | critical |
| Stack degraded | Some services of such a stack stopped | warning |
| Unhealthy | A healthcheck reports `unhealthy` | critical |
| Host unreachable | Three failed SSH polls in a row | critical |
| Disk almost full | The fullest of `/` and the Docker data directory reaches the threshold (default 85%, set 50-99 in Settings) | warning, critical from 95% |
| Container restarted | Docker restarted a container, or it restarted outside the UI | info (one message, grouped per 2 minutes) |

Behavior worth knowing:

- A container is only alerted on if the app saw it running first, so containers that were already stopped when you added the host stay quiet.
- A container that exits with code 0 and has no restart policy is treated as a finished one-shot job and ignored.
- Stack members are reported at stack level, not once per container.
- The disk alert stays open until usage falls 3 points below the threshold (82% for the default), so a host sitting at the line does not flap. Reclaim space from the host page's **Clean up** dialog ([host clean-up](hosts.md#cleaning-up-docker-hosts)), which scans first and asks you to pick what is removed; the monitor itself never deletes anything.
- Incident rows on Overview and Alerts link to the affected stack, container, host, cluster or workload.
- Resolving an incident by hand silences it until the condition clears and comes back.
- Events and resolved incidents are kept for 30 days; audit events (those with an actor) for 180 days.

## Mutes and maintenance windows

Mute a whole host, a stack or a single container for 30 minutes up to 7 days, from the Alerts page, a host page or a container panel. While a mute is active, incidents still open and appear in the UI (with a `muted` badge), but nothing is sent to Slack or any webhook, including reminders. If the problem is still present when the mute ends, the alert is sent then. If it clears during the mute, nothing is sent at all, not even a recovery message. Mutes are written to the event log.

## Additional webhooks

Besides Slack, up to **2** webhooks can receive the same alerts. **Settings > Webhooks**, *Add webhook*: name, URL, format, the alert types it should receive, optional extra headers, and the payload.

| Format | URL | Payload |
|---|---|---|
| Custom JSON | any endpoint that accepts a JSON `POST` | your template, with placeholders |
| Slack compatible | Slack, Mattermost or Rocket.Chat incoming webhook | the same attachments body the Slack card sends |
| Discord | Discord channel webhook | `content` plus one embed with severity colour |
| ntfy | topic URL, `https://ntfy.sh/<topic>` or `http://ntfy.lan/<topic>` | `title`, `message`, `priority`, `tags` |
| Gotify | `https://gotify.lan/message?token=...` | `title`, `message`, `priority` |

A custom template is JSON with `{{placeholders}}` inside string values. The values are escaped for you, so quotes, backslashes and newlines in a log line cannot break the payload; the template must still render valid JSON, which is checked when you save it.

```json
{
  "title": "{{title}}",
  "message": "{{summary}}",
  "severity": "{{severity}}",
  "event": "{{event}}",
  "host": "{{host}}",
  "target": "{{target}}",
  "incident": "{{incident}}",
  "time": "{{timestamp}}",
  "url": "{{url}}"
}
```

| Placeholder | Value |
|---|---|
| `{{event}}` | `open`, `remind`, `resolved`, `digest` or `test` |
| `{{severity}}` | `critical`, `warning` or `info` |
| `{{title}}` | the Slack title, e.g. `Recovered: Container stopped: caddy` |
| `{{type}}` `{{target}}` `{{host}}` `{{stack}}` `{{summary}}` | the incident fields (`{{stack}}` is empty when there is none) |
| `{{logs}}` | the last 5 log lines, redacted; empty on recoveries and digests |
| `{{incident}}` / `{{incidentNumeric}}` | `INC-42` / `42` |
| `{{timestamp}}` / `{{epoch}}` | ISO 8601 / unix seconds |
| `{{url}}` | `CM_PUBLIC_URL/#/alerts` when `CM_PUBLIC_URL` is set |

Behaviour worth knowing:

- **Alert types** are the master list for every channel. An incident reaches a webhook only when its type is switched on *both* globally and for that webhook (plus *Recovery messages* for the resolved follow-up); switching a type off in Settings silences it for Slack and all webhooks. *Daily update digest* subscribes the webhook to the image update summary, sent at the hour chosen in Settings (default 09:00, container time zone).
- Every webhook has its own *Enabled* switch, independent of *Send alerts to Slack*. If Slack is switched off and webhooks are on, they still receive alerts, and an incident counts as notified once any channel delivers.
- URLs and headers are encrypted with the app key and never returned: the list shows a masked URL and header names only. **http://** is allowed for receivers on your LAN; link-local addresses (`169.254.x.x`), credentials in the URL and redirects are refused.
- Delivery is a single `POST` with a 10 second timeout and no retries, in parallel with Slack, and it runs off the polling loop: a hanging endpoint cannot delay the next poll. Failures are recorded per webhook (shown as *failed* with the reason) and written to Events; they never break the alert flow. After 5 failures in a row an endpoint is **paused for 15 minutes** (shown as *paused* on its row) and skipped, so one dead receiver cannot slow every alert; a successful *Test* clears the pause.
- The daily digest runs at the first tick at or after its configured hour; if the send fails it is retried every 5 minutes for the rest of the day, and the day only counts as done once it went out (or there was nothing to report).
- Examples: Discord and ntfy need no template (pick the format). Grafana webhook contact points accept a custom template such as `{"title": "{{title}}", "message": "{{summary}}", "tags": ["container-manager"]}`, and Uptime Kuma or a Home Assistant automation can take `{"state": "{{severity}}", "message": "{{title}} - {{summary}}", "host": "{{host}}"}`.

Related: [Events and the audit log](access.md#audit-view), [Configuration](../README.md#configuration).
