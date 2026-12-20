import { withFirmWrite } from './pool.js';
import { newRef, type RefKind } from '../lib/refs.js';
import { refsFor } from './refs.js';
import { writeAudit } from './audit.js';
import { randomUUID } from 'node:crypto';

// Scheduled ingestion, never a read-tool side effect. The unique source token
// preserves staff acknowledgement across sweeps and across replicas.
export async function monitor(firm: string) {
  return withFirmWrite(firm, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,32))', [firm]);
    const events = await c.query(
      `WITH signals AS (
    SELECT 'breach' AS kind,'violation' AS subject,id,created_at AS at FROM prop_rule_violations
      WHERE firm_id=$1 AND severity IN ('breach','lock') AND created_at>now()-interval '90 days'
    UNION ALL SELECT 'flag','flag',id,created_at FROM group_trading_flags WHERE firm_id=$1 AND status='flagged'
    UNION ALL SELECT 'aged_reward','reward',id,requested_at FROM prop_reward_requests WHERE firm_id=$1 AND status='pending' AND requested_at<now()-interval '24 hours'
    UNION ALL SELECT 'expiring_eval','account',id,evaluation_expires_at-interval '72 hours' FROM accounts WHERE firm_id=$1 AND evaluation_phase='evaluation'
      AND status='active' AND evaluation_expires_at BETWEEN now() AND now()+interval '72 hours'
    UNION ALL SELECT 'near_limit','account',a.id,now() FROM accounts a JOIN prop_tiers t ON t.firm_id=a.firm_id AND t.id=a.tier_id
      WHERE a.firm_id=$1 AND a.status='active' AND ((t.soft_daily_drawdown_minor>0 AND a.daily_start_balance_minor-a.equity_minor>=0.8*t.soft_daily_drawdown_minor)
        OR (t.hard_loss_limit_minor>0 AND t.starting_balance_minor-a.balance_minor>=0.8*t.hard_loss_limit_minor)))
    SELECT s.* FROM signals s WHERE NOT EXISTS(SELECT FROM partner_alerts x WHERE x.firm_id=$1 AND x.source_token=s.kind||':'||s.id)
     ORDER BY s.at DESC LIMIT 500`,
      [firm],
    );
    for (const kind of ['violation', 'flag', 'reward', 'account'] as RefKind[]) {
      const rows = events.rows.filter((x) => x.subject === kind);
      const map = await refsFor(
        c,
        firm,
        kind,
        rows.map((x) => Number(x.id)),
      );
      if (!rows.length) continue;
      const alerts = rows.map((x) => ({
        ref: newRef('alert'),
        token: x.kind + ':' + x.id,
        kind: x.kind,
        subjects: [map.get(Number(x.id))],
        at: x.at,
      }));
      await c.query(
        `INSERT INTO partner_alerts(firm_id,alert_ref,kind,severity,title,subject_refs,created_by,source_token,created_at)
    SELECT $1,ref,kind,CASE WHEN kind='breach' THEN 'high' ELSE 'warning' END,replace(kind,'_',' '),subjects,'monitor',token,coalesce(at,now())
    FROM jsonb_to_recordset($2) AS x(ref text,token text,kind text,subjects jsonb,at timestamptz)
    ON CONFLICT DO NOTHING`,
        [firm, JSON.stringify(alerts)],
      );
    }
    const keys = await c.query(
      `WITH activity AS (
   SELECT key_id,count(*) FILTER(WHERE at>=now()-interval '1 hour') AS recent,
    count(*) FILTER(WHERE at<now()-interval '1 hour') AS baseline,
    count(*) FILTER(WHERE outcome='error' AND at>=now()-interval '5 minutes') AS failures
   FROM mcp_audit_log WHERE firm_id=$1 AND kind='tool_call' AND at>=now()-interval '169 hours' GROUP BY key_id)
   SELECT k.key_id,a.failures,(k.created_at<=now()-interval '169 hours' AND a.baseline>0 AND a.recent>10*a.baseline/168.0) AS spike
   FROM partner_api_keys k JOIN activity a USING(key_id) WHERE k.firm_id=$1 AND k.status='active'
     AND (k.breaker_open_until IS NULL OR k.breaker_open_until<=now())`,
      [firm],
    );
    for (const k of keys.rows) {
      if (!k.spike && +k.failures < 5) continue;
      if (k.spike) {
        await c.query("UPDATE partner_api_keys SET status='suspended' WHERE key_id=$1 AND status='active'", [
          k.key_id,
        ]);
        await c.query(
          "UPDATE partner_proposals SET state='withdrawn',version=version+1 WHERE key_id=$1 AND state='pending'",
          [k.key_id],
        );
      } else
        await c.query(
          "UPDATE partner_api_keys SET breaker_open_until=now()+interval '15 minutes' WHERE key_id=$1",
          [k.key_id],
        );
      const event = k.spike ? 'suspended' : 'breaker';
      await c.query(
        "INSERT INTO mcp_outbox(firm_id,event,ref,kind) VALUES($1,$2,$3,'volume_or_error_anomaly') ON CONFLICT DO NOTHING",
        [firm, event, k.key_id + ':' + Date.now()],
      );
      await writeAudit(
        c,
        { firmId: firm, keyId: k.key_id, requestId: randomUUID(), ip: null, userAgent: 'monitor' },
        { kind: 'key_event', tool: event, outcome: 'ok' },
      );
    }
  });
}
