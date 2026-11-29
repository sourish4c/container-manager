export const MAX_TAGS = 8;
const TAG_RE = /^[a-z0-9][a-z0-9_.:-]{0,23}$/;

/** Accepts an array or a comma-separated string. Lowercases, trims, de-duplicates and validates. */
export function normalizeTags(input: unknown): string[] {
  if (input === undefined || input === null || input === '') return [];
  const raw = Array.isArray(input) ? input : typeof input === 'string' ? input.split(',') : null;
  if (!raw) throw new Error('Tags must be a list.');
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t !== 'string') throw new Error('Tags must be text.');
    const v = t.trim().toLowerCase();
    if (!v) continue;
    if (!TAG_RE.test(v)) throw new Error(`Invalid tag "${t.trim().slice(0, 30)}": use letters, digits, dot, dash, underscore or colon (max 24 characters).`);
    if (!out.includes(v)) out.push(v);
  }
  if (out.length > MAX_TAGS) throw new Error(`At most ${MAX_TAGS} tags per host.`);
  return out;
}

export const parseTags = (stored: string | null | undefined): string[] => {
  try { const v = JSON.parse(stored ?? '[]'); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; } catch { return []; }
};
