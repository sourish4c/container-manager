export interface DiffLine { t: ' ' | '+' | '-'; s: string }

/** Line diff (longest common subsequence). Shows removed lines too and copes with moved or repeated lines. */
export function lineDiff(a: string, b: string): DiffLine[] {
  const x = a.split('\n'), y = b.split('\n');
  let lo = 0;
  while (lo < x.length && lo < y.length && x[lo] === y[lo]) lo++;
  let hx = x.length, hy = y.length;
  while (hx > lo && hy > lo && x[hx - 1] === y[hy - 1]) { hx--; hy--; }
  const head = x.slice(0, lo).map((s): DiffLine => ({ t: ' ', s }));
  const tail = x.slice(hx).map((s): DiffLine => ({ t: ' ', s }));
  const mx = x.slice(lo, hx), my = y.slice(lo, hy);
  const n = mx.length, m = my.length;
  const mid: DiffLine[] = [];
  if (n * m > 4_000_000) { // too large for the table: show the changed block as removed then added
    for (const s of mx) mid.push({ t: '-', s });
    for (const s of my) mid.push({ t: '+', s });
  } else {
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = mx[i] === my[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (mx[i] === my[j]) { mid.push({ t: ' ', s: mx[i]! }); i++; j++; }
      else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) mid.push({ t: '-', s: mx[i++]! });
      else mid.push({ t: '+', s: my[j++]! });
    }
    while (i < n) mid.push({ t: '-', s: mx[i++]! });
    while (j < m) mid.push({ t: '+', s: my[j++]! });
  }
  return [...head, ...mid, ...tail];
}
