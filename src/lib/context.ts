/**
 * Frozen per-request firm context (spec 2.5 layer 1). Built by the auth
 * middleware from the bearer key only — never from tool input, headers or
 * body (T5/T6).
 */
export interface FirmContext {
  readonly firmId: string;
  readonly firmDisplayName: string;
  readonly firmTimeZone: string;
  readonly firmStatus: 'active' | 'suspended';
  readonly keyId: string;
  readonly keyRowId: string;
  readonly scopes: ReadonlySet<string>;
  readonly shareNames: boolean;
  readonly firmShareNames: boolean;
  readonly allowActions: boolean;
  readonly allowProposals: boolean;
  readonly rewardsFourEyesThresholdMinor: number | null;
  readonly noSelfApproval: boolean;
  readonly keyCreatedBy: number | null;
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly requestId: string;
}

export function scopeAllows(ctx: FirmContext, tool: string, groups: string[]): boolean {
  if (ctx.scopes.has(tool)) return true;
  return groups.some((g) => ctx.scopes.has(g));
}
