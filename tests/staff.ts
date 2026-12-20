import { staffTx } from '../src/dashboard/workflow.js';
import { writePool } from '../src/db/pool.js';
import { createKey as issue, revokeKey as revoke } from '../src/db/keys.js';
export const createKey = (args: Parameters<typeof issue>[0]) =>
  staffTx(writePool, args.firmId, (c) => issue(args, c));
export const revokeKey = (id: string, by: number, reason: string, firm: string) =>
  staffTx(writePool, firm, (c) => revoke(id, by, reason, firm, c));
export { authenticateKey, recordAuthFailure, isIpBlocked } from '../src/db/keys.js';
