import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  clampPage,
  DEFAULT_PAGE_SIZE,
  normalizeSize,
  PAGE_SIZES,
  pageCount,
  PageSize,
  pageWindow,
  parsePage,
  rangeLabel,
} from './paging';
import { Icon } from './ui';

const STORAGE_KEY = 'cm-page-size';

/**
 * Hook to manage page size across pages.
 * Reads size from URL search params first, then localStorage, then default (20).
 * Setter writes both URL and localStorage, and removes ?page= from URL.
 */
export function useListSize(): [PageSize, (s: PageSize) => void] {
  const [sp, setSp] = useSearchParams();

  const urlSize = normalizeSize(sp.get('size'));
  let localSize: PageSize | null = null;
  try {
    localSize = normalizeSize(localStorage.getItem(STORAGE_KEY));
  } catch {
    // fallback silently
  }

  const effectiveSize: PageSize = urlSize ?? localSize ?? DEFAULT_PAGE_SIZE;

  const setSize = (newSize: PageSize) => {
    const valid = normalizeSize(newSize) ?? DEFAULT_PAGE_SIZE;
    try {
      localStorage.setItem(STORAGE_KEY, String(valid));
    } catch {
      // ignore
    }
    const n = new URLSearchParams(sp);
    n.set('size', String(valid));
    n.delete('page');
    setSp(n, { replace: true });
  };

  return [effectiveSize, setSize];
}

/**
 * Hook to manage URL-backed pagination (for Containers and Stacks).
 * Returns the clamped 1-based page.
 * Resets to page 1 when resetKey changes after the first render.
 * Clamps when total shrinks without resetting to 1.
 * Setter updates URL with replace: true, omitting page when it is 1.
 */
export function useUrlPage(
  total: number,
  size: number,
  resetKey: string,
  ready = true
): [number, (p: number) => void] {
  const [sp, setSp] = useSearchParams();
  const rawPage = parsePage(sp.get('page'));
  const totalPages = pageCount(total, size);
  const clamped = clampPage(rawPage, totalPages);

  const isFirstRender = useRef(true);
  const prevResetKey = useRef(resetKey);

  // If filter resetKey changed after first render, reset page to 1
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      prevResetKey.current = resetKey;
      return;
    }
    if (prevResetKey.current !== resetKey) {
      prevResetKey.current = resetKey;
      const curParam = sp.get('page');
      if (curParam && curParam !== '1') {
        const n = new URLSearchParams(sp);
        n.delete('page');
        setSp(n, { replace: true });
      }
    }
  }, [resetKey, sp, setSp]);

  // If raw page in URL is out of bounds (e.g. total changed and page needs clamping),
  // update the URL to match clamped page without infinite loops
  useEffect(() => {
    // while data is loading the total is 0: do not strip ?page= from the URL
    if (ready && rawPage !== clamped) {
      const n = new URLSearchParams(sp);
      if (clamped <= 1) {
        n.delete('page');
      } else {
        n.set('page', String(clamped));
      }
      setSp(n, { replace: true });
    }
  }, [ready, rawPage, clamped, sp, setSp]);

  const setPage = (newPage: number) => {
    const p = clampPage(newPage, totalPages);
    const n = new URLSearchParams(sp);
    if (p <= 1) {
      n.delete('page');
    } else {
      n.set('page', String(p));
    }
    setSp(n, { replace: true });
  };

  return [clamped, setPage];
}

/**
 * Hook to manage component-state pagination (for individual host cards on Ports page).
 * Resets to page 1 when resetKey changes after the first render.
 * Clamps when total shrinks without resetting to 1.
 */
export function useLocalPage(
  total: number,
  size: number,
  resetKey: string
): [number, (p: number) => void] {
  const [page, setPageState] = useState(1);
  const totalPages = pageCount(total, size);
  const clamped = clampPage(page, totalPages);

  const isFirstRender = useRef(true);
  const prevResetKey = useRef(resetKey);

  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      prevResetKey.current = resetKey;
      return;
    }
    if (prevResetKey.current !== resetKey) {
      prevResetKey.current = resetKey;
      setPageState(1);
    }
  }, [resetKey]);

  useEffect(() => {
    if (page !== clamped) {
      setPageState(clamped);
    }
  }, [page, clamped]);

  const setPage = (newPage: number) => {
    setPageState(clampPage(newPage, totalPages));
  };

  return [clamped, setPage];
}

export interface PagerProps {
  page: number;
  pages: number;
  onPage: (p: number) => void;
}

/**
 * Pager navigation controls: Previous, numbered page buttons with windowing, and Next.
 * On narrow screens (< 640px), numbered buttons are hidden via CSS, replaced by "Page X of Y".
 */
export function Pager({ page, pages, onPage }: PagerProps) {
  if (pages <= 1) {
    return null;
  }

  const windowItems = pageWindow(page, pages);

  return (
    <nav className="pager" aria-label="Pagination">
      <button
        type="button"
        className="btn sm"
        disabled={page <= 1}
        onClick={() => onPage(page - 1)}
        aria-label="Previous page"
      >
        Previous
      </button>

      {/* Full numbered buttons (hidden on narrow screens via CSS) */}
      <div className="pager-numbers">
        {windowItems.map((item, idx) => {
          if (item === '…') {
            return (
              <span key={`ellipsis-${idx}`} className="pager-ellipsis" aria-hidden="true">
                …
              </span>
            );
          }
          const isCurrent = item === page;
          return (
            <button
              key={item}
              type="button"
              className={`btn sm pager-num ${isCurrent ? 'primary' : ''}`}
              aria-current={isCurrent ? 'page' : undefined}
              aria-label={`Page ${item}`}
              onClick={() => onPage(item)}
            >
              {item}
            </button>
          );
        })}
      </div>

      {/* Compact text label shown on narrow screens */}
      <span className="pager-compact-label" aria-hidden="true">
        Page {page} of {pages}
      </span>

      <button
        type="button"
        className="btn sm"
        disabled={page >= pages}
        onClick={() => onPage(page + 1)}
        aria-label="Next page"
      >
        Next
      </button>
    </nav>
  );
}

export interface PageToolbarProps {
  total: number;
  page: number;
  size: PageSize;
  onPage: (p: number) => void;
  onSize: (s: PageSize) => void;
}

/**
 * Top pagination toolbar displayed above list/cards.
 * Contains rows-per-page select, range label, and pager.
 */
export function PageToolbar({ total, page, size, onPage, onSize }: PageToolbarProps) {
  if (total === 0) {
    return null;
  }

  const pages = pageCount(total, size);
  const label = rangeLabel(page, size, total);

  return (
    <div className="page-toolbar">
      <div className="page-toolbar-left">
        <label className="page-toolbar-label">
          <span className="sub">Rows per page:</span>
          <select
            className="input sm"
            style={{ width: 'auto', height: 26, padding: '0 8px', fontSize: 12 }}
            aria-label="Rows per page"
            value={size}
            onChange={e => onSize(Number(e.target.value) as PageSize)}
          >
            {PAGE_SIZES.map(s => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <span className="sub page-range-label">{label}</span>
      </div>

      <div className="page-toolbar-right">
        <Pager page={page} pages={pages} onPage={onPage} />
      </div>
    </div>
  );
}
