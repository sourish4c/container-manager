import { describe, expect, it } from 'vitest';
import {
  clampPage,
  DEFAULT_PAGE_SIZE,
  normalizeSize,
  PAGE_SIZES,
  pageByGroups,
  pageCount,
  pageWindow,
  parsePage,
  rangeLabel,
  sliceFor,
} from '../../web/src/paging.ts';

describe('paging pure module', () => {
  describe('constants', () => {
    it('defines expected page sizes and default', () => {
      expect(PAGE_SIZES).toEqual([20, 50, 100]);
      expect(DEFAULT_PAGE_SIZE).toBe(20);
    });
  });

  describe('normalizeSize', () => {
    it('accepts valid numbers', () => {
      expect(normalizeSize(20)).toBe(20);
      expect(normalizeSize(50)).toBe(50);
      expect(normalizeSize(100)).toBe(100);
    });

    it('accepts valid numeric strings', () => {
      expect(normalizeSize('20')).toBe(20);
      expect(normalizeSize('50')).toBe(50);
      expect(normalizeSize('100')).toBe(100);
      expect(normalizeSize(' 50 ')).toBe(50);
    });

    it('rejects invalid numbers and strings', () => {
      expect(normalizeSize(0)).toBeNull();
      expect(normalizeSize(10)).toBeNull();
      expect(normalizeSize(25)).toBeNull();
      expect(normalizeSize(200)).toBeNull();
      expect(normalizeSize(-20)).toBeNull();
      expect(normalizeSize('')).toBeNull();
      expect(normalizeSize('   ')).toBeNull();
      expect(normalizeSize(null)).toBeNull();
      expect(normalizeSize(undefined)).toBeNull();
      expect(normalizeSize('abc')).toBeNull();
      expect(normalizeSize(NaN)).toBeNull();
      expect(normalizeSize(Infinity)).toBeNull();
    });
  });

  describe('pageCount', () => {
    it('returns at least 1 even when total is 0 or negative', () => {
      expect(pageCount(0, 50)).toBe(1);
      expect(pageCount(-5, 50)).toBe(1);
    });

    it('handles exact multiples', () => {
      expect(pageCount(40, 20)).toBe(2);
      expect(pageCount(100, 50)).toBe(2);
      expect(pageCount(300, 100)).toBe(3);
    });

    it('handles one over', () => {
      expect(pageCount(41, 20)).toBe(3);
      expect(pageCount(51, 50)).toBe(2);
      expect(pageCount(101, 100)).toBe(2);
    });

    it('handles size larger than total', () => {
      expect(pageCount(10, 50)).toBe(1);
      expect(pageCount(1, 100)).toBe(1);
    });

    it('treats size <= 0 safely as 1', () => {
      expect(pageCount(10, 0)).toBe(10);
      expect(pageCount(10, -5)).toBe(10);
    });
  });

  describe('clampPage and parsePage', () => {
    it('clampPage clamps to 1..pages', () => {
      expect(clampPage(0, 5)).toBe(1);
      expect(clampPage(-10, 5)).toBe(1);
      expect(clampPage(1, 5)).toBe(1);
      expect(clampPage(3, 5)).toBe(3);
      expect(clampPage(5, 5)).toBe(5);
      expect(clampPage(6, 5)).toBe(5);
      expect(clampPage(100, 5)).toBe(5);
    });

    it('clampPage handles non-numbers, NaN and floats', () => {
      expect(clampPage(NaN, 5)).toBe(1);
      expect(clampPage(undefined as unknown as number, 5)).toBe(1);
      expect(clampPage(3.7, 5)).toBe(3);
    });

    it('parsePage extracts positive integers or defaults to 1', () => {
      expect(parsePage(1)).toBe(1);
      expect(parsePage(4)).toBe(4);
      expect(parsePage('5')).toBe(5);
      expect(parsePage('  12  ')).toBe(12);
      expect(parsePage(0)).toBe(1);
      expect(parsePage(-5)).toBe(1);
      expect(parsePage('0')).toBe(1);
      expect(parsePage('-10')).toBe(1);
      expect(parsePage('abc')).toBe(1);
      expect(parsePage(null)).toBe(1);
      expect(parsePage(undefined)).toBe(1);
      expect(parsePage(NaN)).toBe(1);
      expect(parsePage(2.9)).toBe(2);
    });
  });

  describe('sliceFor', () => {
    const list = Array.from({ length: 45 }, (_, i) => i + 1);

    it('slices first, middle, last and short pages', () => {
      expect(sliceFor(list, 1, 20)).toEqual(list.slice(0, 20));
      expect(sliceFor(list, 2, 20)).toEqual(list.slice(20, 40));
      expect(sliceFor(list, 3, 20)).toEqual(list.slice(40, 45));
    });

    it('returns empty array for out of range page', () => {
      expect(sliceFor(list, 4, 20)).toEqual([]);
    });

    it('handles empty list without mutating input', () => {
      const empty: number[] = [];
      expect(sliceFor(empty, 1, 20)).toEqual([]);

      const orig = [1, 2, 3];
      const copy = [...orig];
      sliceFor(orig, 1, 2);
      expect(orig).toEqual(copy);
    });
  });

  describe('rangeLabel', () => {
    it('formats normal page', () => {
      expect(rangeLabel(1, 20, 87)).toBe('1-20 of 87');
      expect(rangeLabel(2, 20, 87)).toBe('21-40 of 87');
    });

    it('formats last short page', () => {
      expect(rangeLabel(5, 20, 87)).toBe('81-87 of 87');
    });

    it('formats single item', () => {
      expect(rangeLabel(1, 50, 1)).toBe('1-1 of 1');
    });

    it('formats empty list', () => {
      expect(rangeLabel(1, 50, 0)).toBe('0 results');
      expect(rangeLabel(2, 20, 0)).toBe('0 results');
    });

    it('clamps out of range page when computing label', () => {
      expect(rangeLabel(10, 20, 45)).toBe('41-45 of 45');
    });
  });

  describe('pageWindow', () => {
    it('matches exact examples in PLAN section 14.3', () => {
      // 1 page gives [1]
      expect(pageWindow(1, 1)).toEqual([1]);
      // 2 pages
      expect(pageWindow(1, 2)).toEqual([1, 2]);
      expect(pageWindow(2, 2)).toEqual([1, 2]);
      // 5 pages at page 3 gives [1,2,3,4,5]
      expect(pageWindow(3, 5)).toEqual([1, 2, 3, 4, 5]);
      // 12 pages at 1 gives [1,2,'…',12]
      expect(pageWindow(1, 12)).toEqual([1, 2, '…', 12]);
      // 12 pages at 6 gives [1,'…',5,6,7,'…',12]
      expect(pageWindow(6, 12)).toEqual([1, '…', 5, 6, 7, '…', 12]);
      // 12 pages at 3 gives [1,2,3,4,'…',12]
      expect(pageWindow(3, 12)).toEqual([1, 2, 3, 4, '…', 12]);
      // 12 pages at 11 gives [1,'…',10,11,12]
      expect(pageWindow(11, 12)).toEqual([1, '…', 10, 11, 12]);
      // 7 pages at 4 gives [1,2,3,4,5,6,7]
      expect(pageWindow(4, 7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });

    it('satisfies property check for pages 1..40 and every page', () => {
      for (let pages = 1; pages <= 40; pages++) {
        for (let page = 1; page <= pages; page++) {
          const win = pageWindow(page, pages);

          // Starts with 1
          expect(win[0]).toBe(1);
          // Ends with pages
          expect(win[win.length - 1]).toBe(pages);
          // Contains current page
          expect(win).toContain(page);

          // Strictly increasing apart from ellipses, no adjacent ellipses, no ellipsis for single gap
          let lastNum = 0;
          let lastWasEllipsis = false;

          for (let i = 0; i < win.length; i++) {
            const item = win[i];
            if (item === '…') {
              expect(lastWasEllipsis).toBe(false);
              lastWasEllipsis = true;
            } else {
              expect(item).toBeGreaterThan(lastNum);
              if (lastWasEllipsis) {
                // If there was an ellipsis, gap between numbers must be > 2 (i.e. at least 2 numbers omitted)
                expect(item - lastNum).toBeGreaterThan(2);
              } else if (i > 0) {
                // Consecutive numbers without ellipsis must be adjacent
                expect(item - lastNum).toBe(1);
              }
              lastNum = item;
              lastWasEllipsis = false;
            }
          }
        }
      }
    });
  });

  describe('pageByGroups', () => {
    interface PortRow {
      proto: string;
      port: number;
      name: string;
    }

    const keyFn = (r: PortRow) => `${r.proto}:${r.port}`;

    it('returns empty array [] for empty list', () => {
      expect(pageByGroups<PortRow>([], keyFn, 20)).toEqual([]);
    });

    it('treats size < 1 as 1', () => {
      const items: PortRow[] = [
        { proto: 'tcp', port: 80, name: 'c1' },
        { proto: 'tcp', port: 443, name: 'c2' },
      ];
      const p = pageByGroups(items, keyFn, 0);
      expect(p).toHaveLength(2);
      expect(p[0]).toEqual([items[0]]);
      expect(p[1]).toEqual([items[1]]);
    });

    it('never splits groups across pages', () => {
      const items: PortRow[] = [
        { proto: 'tcp', port: 80, name: 'c1' },
        { proto: 'tcp', port: 80, name: 'c2' },
        { proto: 'tcp', port: 80, name: 'c3' },
        { proto: 'tcp', port: 443, name: 'c4' },
        { proto: 'tcp', port: 443, name: 'c5' },
        { proto: 'tcp', port: 8080, name: 'c6' },
      ];

      // With size = 2:
      // Group 1 (port 80): 3 rows -> fills page 1 with 3 rows (>= 2)
      // Group 2 (port 443): 2 rows -> fills page 2 with 2 rows (>= 2)
      // Group 3 (port 8080): 1 row -> last page with 1 row
      const pages = pageByGroups(items, keyFn, 2);
      expect(pages).toHaveLength(3);
      expect(pages[0]).toEqual(items.slice(0, 3));
      expect(pages[1]).toEqual(items.slice(3, 5));
      expect(pages[2]).toEqual(items.slice(5, 6));
    });

    it('ensures every page except the last holds at least size rows', () => {
      const items: PortRow[] = [];
      for (let p = 1; p <= 15; p++) {
        items.push({ proto: 'tcp', port: p, name: `app-${p}` });
      }
      const pages = pageByGroups(items, keyFn, 5);
      expect(pages).toHaveLength(3);
      expect(pages[0].length).toBe(5);
      expect(pages[1].length).toBe(5);
      expect(pages[2].length).toBe(5);

      const pages4 = pageByGroups(items, keyFn, 4);
      // 15 items: 4, 4, 4, 3
      expect(pages4).toHaveLength(4);
      expect(pages4[0].length).toBeGreaterThanOrEqual(4);
      expect(pages4[1].length).toBeGreaterThanOrEqual(4);
      expect(pages4[2].length).toBeGreaterThanOrEqual(4);
      expect(pages4[3].length).toBe(3);
    });

    it('returns all items in order exactly once', () => {
      const items: PortRow[] = [
        { proto: 'tcp', port: 80, name: 'c1' },
        { proto: 'tcp', port: 80, name: 'c2' },
        { proto: 'tcp', port: 81, name: 'c3' },
        { proto: 'udp', port: 80, name: 'c4' },
        { proto: 'tcp', port: 443, name: 'c5' },
      ];
      const pages = pageByGroups(items, keyFn, 2);
      const flattened = pages.flat();
      expect(flattened).toEqual(items);
    });

    it('returns one page when a single group is larger than size', () => {
      const items: PortRow[] = [
        { proto: 'tcp', port: 80, name: 'c1' },
        { proto: 'tcp', port: 80, name: 'c2' },
        { proto: 'tcp', port: 80, name: 'c3' },
        { proto: 'tcp', port: 80, name: 'c4' },
      ];
      const pages = pageByGroups(items, keyFn, 2);
      expect(pages).toHaveLength(1);
      expect(pages[0]).toEqual(items);
    });
  });
});
