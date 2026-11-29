export const PAGE_SIZES = [20, 50, 100] as const;
export const DEFAULT_PAGE_SIZE = 20;
export type PageSize = typeof PAGE_SIZES[number];

/**
 * Normalizes input to one of the allowed page sizes (20, 50, 100),
 * accepting either numbers or numeric strings. Returns null if invalid.
 */
export function normalizeSize(v: unknown): PageSize | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (PAGE_SIZES.includes(n as PageSize)) {
    return n as PageSize;
  }
  return null;
}

/**
 * Computes total number of pages. Always returns at least 1, even if total <= 0.
 * If size <= 0, size defaults to 1 to avoid division by zero.
 */
export function pageCount(total: number, size: number): number {
  const s = Math.max(1, Math.floor(size));
  const t = Math.max(0, Math.floor(total));
  return Math.max(1, Math.ceil(t / s));
}

/**
 * Clamps a page number into 1..pages.
 * If NaN, not a number, or less than 1, returns 1.
 * If greater than pages, returns pages.
 */
export function clampPage(page: number, pages: number): number {
  const pCount = Math.max(1, Math.floor(pages));
  if (typeof page !== 'number' || isNaN(page) || page < 1) {
    return 1;
  }
  const p = Math.floor(page);
  if (p > pCount) {
    return pCount;
  }
  return p;
}

/**
 * Parses unknown input into a positive integer page number, defaulting to 1.
 */
export function parsePage(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (isNaN(n) || !Number.isFinite(n) || n < 1) {
    return 1;
  }
  return Math.floor(n);
}

/**
 * Slices an array of items for the given 1-based page and page size.
 * Returns a new array, does not mutate items.
 */
export function sliceFor<T>(items: T[], page: number, size: number): T[] {
  if (!items || items.length === 0) {
    return [];
  }
  const s = Math.max(1, Math.floor(size));
  const p = Math.max(1, Math.floor(page));
  const start = (p - 1) * s;
  return items.slice(start, start + s);
}

/**
 * Formats range label such as "21-40 of 87", "1-1 of 1", or "0 results".
 * Uses a plain hyphen (-).
 */
export function rangeLabel(page: number, size: number, total: number): string {
  const t = Math.max(0, Math.floor(total));
  if (t === 0) {
    return '0 results';
  }
  const s = Math.max(1, Math.floor(size));
  const p = clampPage(page, pageCount(t, s));
  const start = (p - 1) * s + 1;
  const end = Math.min(t, p * s);
  return `${start}-${end} of ${t}`;
}

/**
 * Returns window of pages to display in pagination controls.
 * Always includes first page, last page, current page, and current +/- 1.
 * A gap of exactly 1 missing page is displayed as that number (not an ellipsis).
 * A longer gap becomes a single '…'.
 */
export function pageWindow(page: number, pages: number): (number | '…')[] {
  const pCount = Math.max(1, Math.floor(pages));
  const current = clampPage(page, pCount);

  if (pCount <= 1) {
    return [1];
  }

  // Include 1, pCount, current, current - 1, current + 1
  const targets = new Set<number>();
  targets.add(1);
  targets.add(pCount);
  targets.add(current);
  if (current - 1 >= 1) targets.add(current - 1);
  if (current + 1 <= pCount) targets.add(current + 1);

  const sorted = Array.from(targets).sort((a, b) => a - b);
  const result: (number | '…')[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    if (i > 0) {
      const prev = sorted[i - 1];
      const gap = cur - prev;
      if (gap === 2) {
        // Gap of exactly 1 missing number -> show that number directly
        result.push(prev + 1);
      } else if (gap > 2) {
        result.push('…');
      }
    }
    result.push(cur);
  }

  return result;
}

/**
 * Groups items by key, and fills each page with whole groups until the page
 * holds at least `size` rows (or runs out of items).
 * Never splits a group across pages.
 * If size < 1, size is treated as 1.
 * Empty list returns an empty array: [].
 */
export function pageByGroups<T>(items: T[], groupKey: (t: T) => string, size: number): T[][] {
  if (!items || items.length === 0) {
    return [];
  }
  const s = Math.max(1, Math.floor(size));

  // Build consecutive groups
  const groups: T[][] = [];
  let currentGroup: T[] = [];
  let currentKey: string | null = null;

  for (const item of items) {
    const key = groupKey(item);
    if (currentKey === null || key === currentKey) {
      currentGroup.push(item);
      currentKey = key;
    } else {
      groups.push(currentGroup);
      currentGroup = [item];
      currentKey = key;
    }
  }
  if (currentGroup.length > 0) {
    groups.push(currentGroup);
  }

  // Fill pages with whole groups until page holds at least `s` rows
  const pages: T[][] = [];
  let currentPage: T[] = [];

  for (const group of groups) {
    currentPage.push(...group);
    if (currentPage.length >= s) {
      pages.push(currentPage);
      currentPage = [];
    }
  }

  if (currentPage.length > 0) {
    pages.push(currentPage);
  }

  return pages;
}
