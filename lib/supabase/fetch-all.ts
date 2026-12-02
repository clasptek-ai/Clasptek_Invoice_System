/**
 * lib/supabase/fetch-all.ts — Batched PostgREST Anti-Truncation Helper
 *
 * PostgREST enforces a default 1,000-row cap on queries without explicit ranges.
 * This helper transparently pages through `.range(from, to)` until a partial page
 * is returned, preventing silent financial or ledger truncation while safely
 * capping memory with `maxRows`.
 */

export interface FetchAllOptions {
  pageSize?: number;
  maxRows?: number;
}

export async function fetchAllRows<T = Record<string, unknown>>(
  buildPageQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  options: FetchAllOptions = {}
): Promise<{ data: T[]; error: { message: string } | null; truncated: boolean }> {
  const pageSize = Math.max(100, Math.min(options.pageSize ?? 1000, 1000));
  const maxRows = Math.max(pageSize, options.maxRows ?? 25000);
  const allRows: T[] = [];
  let offset = 0;

  while (offset < maxRows) {
    const to = Math.min(offset + pageSize - 1, maxRows - 1);
    const { data, error } = await buildPageQuery(offset, to);
    if (error) {
      return { data: allRows, error, truncated: false };
    }
    const batch = data || [];
    allRows.push(...batch);
    if (batch.length < to - offset + 1) {
      return { data: allRows, error: null, truncated: false };
    }
    offset += batch.length;
  }

  return { data: allRows, error: null, truncated: true };
}
