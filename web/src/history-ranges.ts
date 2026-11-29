/**
 * Time ranges the API accepts for history queries. The server keeps the same list in
 * `api/src/history.ts`; `api/test/consistency.test.ts` fails when the two drift apart.
 */
export const RANGES = ['1h', '6h', '24h', '7d'] as const;
export type Range = (typeof RANGES)[number];

/** Resolution choices next to the charts; `auto` lets the server pick a step for the range. */
export const STEPS: [string, string][] = [['auto', 'Auto'], ['1', '1 min'], ['5', '5 min'], ['15', '15 min'], ['60', '1 hour']];
