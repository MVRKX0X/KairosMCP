/**
 * Machine-readable error codes (spec 3.1). not_found covers both "does not
 * exist" and "belongs to another firm", byte-identical in both cases.
 */
export type ErrorCode =
  | 'not_found'
  | 'tool_not_permitted'
  | 'rate_limited'
  | 'invalid_input'
  | 'stale'
  | 'expired'
  | 'conflict'
  | 'unauthorized'
  | 'forbidden'
  | 'internal';

export class McpError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryAfterSec: number | undefined;

  constructor(code: ErrorCode, message: string, status = 400, retryAfterSec?: number) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

export const notFound = (): McpError => new McpError('not_found', 'not found', 404);
export const unauthorized = (): McpError => new McpError('unauthorized', 'unauthorized', 401);
export const forbidden = (code: ErrorCode, message: string): McpError => new McpError(code, message, 403);
export const rateLimited = (retryAfterSec?: number): McpError =>
  new McpError('rate_limited', 'rate limited', 429, retryAfterSec);
export const conflict = (message: string): McpError => new McpError('conflict', message, 409);
export const stale = (message: string): McpError => new McpError('stale', message, 409);
