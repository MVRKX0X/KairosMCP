import type { ToolResult } from './registry.js';

/** Windowed list output with pagination meta (spec 3.1 envelope). */
export function listResult<T>(
  rows: T[],
  offset: number,
  limit: number,
  summary: string,
  extra?: Partial<ToolResult>,
): ToolResult {
  const truncated = rows.length > limit;
  const page = truncated ? rows.slice(0, limit) : rows;
  return {
    data: {
      items: page,
      next_cursor: truncated ? encode(offset + limit) : null,
    },
    summary,
    rowCount: page.length,
    ...extra,
  };
}

function encode(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

export function singleResult(data: unknown, summary: string, extra?: Partial<ToolResult>): ToolResult {
  return { data, summary, ...extra };
}

/**
 * Response size cap: 256 KB (spec 7.2). Truncates list payload with
 * truncated: true and a cursor.
 */
export function capResponse(result: ToolResult): ToolResult {
  const json = JSON.stringify(result.data);
  if (Buffer.byteLength(json) <= 256 * 1024) return result;
  if (result.data && typeof result.data === 'object' && !Array.isArray(result.data)) {
    const obj = result.data as Record<string, unknown>;
    if (Array.isArray(obj.items)) {
      const items = obj.items as unknown[];
      let low = 0;
      let high = items.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        const trial = JSON.stringify({ ...obj, items: items.slice(0, mid), truncated: true });
        if (Buffer.byteLength(trial) <= 256 * 1024) low = mid;
        else high = mid - 1;
      }
      return {
        ...result,
        data: { ...obj, items: items.slice(0, low), truncated: true },
        rowCount: low,
      };
    }
  }
  return result;
}
