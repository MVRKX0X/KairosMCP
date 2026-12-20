import type pg from 'pg';
import { canDecide, executor, staffTx, type Host } from './workflow.js';
import { keyEvent } from '../db/keys.js';

export type Delivery = {
  firm: string;
  event: string;
  kind: string;
  ageHours: number;
  recipient: number | 'operations';
  path: string;
  channels: ('dashboard' | 'email')[];
  idempotencyKey: string;
};
export type Notify = (event: Delivery) => Promise<void>;

// The main app schedules this worker. Host delivery must deduplicate by
// idempotencyKey and look up email addresses itself, never via MCP.
export async function runJobs(pool: pg.Pool, firm: string, host: Host, notify: Notify) {
  const refs = await staffTx(pool, firm, async (c) => {
    await c.query(
      `INSERT INTO mcp_outbox(firm_id,event,ref,kind)
    SELECT firm_id,'expires_'||days,key_id,'key_expiry' FROM partner_api_keys CROSS JOIN (VALUES(30),(7),(1)) t(days)
    WHERE firm_id=$1 AND status='active' AND ceil(extract(epoch FROM expires_at-now())/86400)=days
    UNION ALL SELECT firm_id,'rotation',key_id,'rotation' FROM partner_api_keys WHERE firm_id=$1 AND status='active' AND reminder_at<=now()
    UNION ALL SELECT id,'digest',current_date::text,'daily_digest' FROM firms WHERE id=$1 AND daily_digest
    ON CONFLICT DO NOTHING`,
      [firm],
    );
    const expired = await c.query(
      "UPDATE partner_api_keys SET status='expired' WHERE firm_id=$1 AND status='active' AND expires_at<=now() RETURNING key_id",
      [firm],
    );
    for (const k of expired.rows) {
      await c.query(
        "UPDATE partner_proposals SET state='withdrawn',version=version+1 WHERE firm_id=$1 AND key_id=$2 AND state='pending'",
        [firm, k.key_id],
      );
      await keyEvent(c, firm, k.key_id, 0, 'expired');
    }
    const result = await c.query(
      `SELECT proposal_ref FROM partner_proposals WHERE firm_id=$1 AND
     (state='approved' OR (state='executing' AND claimed_at<now()-interval '5 minutes')) ORDER BY created_at LIMIT 100`,
      [firm],
    );
    return result.rows.map((row) => String(row.proposal_ref));
  });
  const failures: unknown[] = [];
  const execute = executor(pool, firm, host);
  for (const ref of refs)
    try {
      await execute(ref);
    } catch (err) {
      failures.push(err);
    }
  await staffTx(pool, firm, async (c) => {
    const events = await c.query(
      `SELECT o.event,o.kind,o.ref,p.state,coalesce(p.created_at,o.created_at) AS since,a.notify_roles,k.created_by
    FROM mcp_outbox o LEFT JOIN partner_proposals p ON p.firm_id=o.firm_id AND p.proposal_ref=o.ref
    LEFT JOIN partner_alerts a ON a.firm_id=o.firm_id AND a.alert_ref=o.ref
    LEFT JOIN partner_api_keys k ON k.firm_id=o.firm_id AND k.key_id=o.ref
    WHERE o.firm_id=$1 AND o.delivered_at IS NULL ORDER BY o.created_at LIMIT 100 FOR UPDATE OF o SKIP LOCKED`,
      [firm],
    );
    const staff = (await c.query('SELECT user_id,role FROM admin_roles WHERE firm_id=$1', [firm])).rows;
    for (const e of events.rows) {
      const targets: (number | 'operations')[] = staff
        .filter((m) => {
          if (e.event === 'alert') return e.notify_roles?.includes(m.role);
          if (e.event === 'rotation' || e.event.startsWith('expires_')) return e.created_by === m.user_id;
          if (['pending', 'half', 'escalate'].includes(e.event))
            return (
              e.state === 'pending' &&
              (canDecide(m.role, e.kind) || (e.event === 'escalate' && ['admin', 'super'].includes(m.role)))
            );
          return ['admin', 'super'].includes(m.role);
        })
        .map((m) => m.user_id);
      if (['breaker', 'suspended'].includes(e.event)) targets.push('operations');
      try {
        for (const recipient of targets)
          await notify({
            firm,
            event: e.event,
            kind: e.kind,
            recipient,
            ageHours: Math.floor((Date.now() - e.since.getTime()) / 3600000),
            path: e.state ? '#approvals' : e.event === 'digest' ? '#activity' : '#connection',
            channels: e.event === 'alert' ? ['dashboard'] : ['dashboard', 'email'],
            idempotencyKey: [firm, e.event, e.ref, recipient].join(':'),
          });
        await c.query('UPDATE mcp_outbox SET delivered_at=now() WHERE firm_id=$1 AND event=$2 AND ref=$3', [
          firm,
          e.event,
          e.ref,
        ]);
      } catch (err) {
        failures.push(err);
      }
    }
  });
  if (failures.length) throw new AggregateError(failures, 'dashboard jobs incomplete');
}
