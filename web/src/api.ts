export class ApiError extends Error {
  constructor(message: string, public status: number, public code?: string) { super(message); }
  get blockedLabel(): string { return this.code ? `HTTP ${this.status} · ${this.code}` : `HTTP ${this.status}`; }
}

export async function api<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    headers: { ...(opts.body === undefined ? {} : { 'content-type': 'application/json' }), 'x-cm-csrf': '1' },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    credentials: 'same-origin',
  });
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (!res.ok) {
    if (res.status === 401 && !path.endsWith('/login')) window.dispatchEvent(new Event('cm-unauth'));
    throw new ApiError((data as { error?: string } | null)?.error ?? `Request failed (${res.status})`, res.status, (data as { code?: string } | null)?.code);
  }
  return data as T;
}

/**
 * Upload raw bytes (a database backup) instead of JSON. Kept here so every request goes through one
 * place that sets the CSRF header and treats a 401 the same way `api()` does.
 */
export async function apiUpload<T>(path: string, body: Blob | BufferSource, contentType: string, method: 'POST' | 'PUT' = 'POST'): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': contentType, 'x-cm-csrf': '1' },
    body: body as BodyInit,
    credentials: 'same-origin',
  });
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new Event('cm-unauth'));
    throw new ApiError((data as { error?: string } | null)?.error ?? `Request failed (${res.status})`, res.status, (data as { code?: string } | null)?.code);
  }
  return data as T;
}

/** Probes `/api/health` without throwing, for the wait loop after a restore. */
export async function healthOk(): Promise<boolean> {
  try { const r = await fetch('/api/health', { cache: 'no-store' }); return r.ok; } catch { return false; }
}
