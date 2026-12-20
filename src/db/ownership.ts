import type pg from 'pg';
import { collectRefs, kindOfRef } from '../lib/refs.js';
import { notFound } from '../lib/errors.js';

export async function owned(client: pg.PoolClient, firm: string, refs: string[]) {
  const ids = [...new Set(refs)];
  if (!ids.length) return true;
  const found = await client.query(
    `SELECT ref FROM partner_refs WHERE firm_id=$1 AND ref=ANY($2)
     UNION SELECT proposal_ref FROM partner_proposals WHERE firm_id=$1 AND proposal_ref=ANY($2)
     UNION SELECT alert_ref FROM partner_alerts WHERE firm_id=$1 AND alert_ref=ANY($2)
     UNION SELECT report_ref FROM partner_reports WHERE firm_id=$1 AND report_ref=ANY($2)
     UNION SELECT review_ref FROM partner_reviews WHERE firm_id=$1 AND review_ref=ANY($2)`,
    [firm, ids],
  );
  return found.rowCount === ids.length;
}

export async function checkInputs(client: pg.PoolClient, firm: string, args: Record<string, unknown>) {
  const refs: string[] = [];
  if (args.filters && typeof args.filters === 'object')
    await checkInputs(client, firm, args.filters as Record<string, unknown>);
  for (const [name, v] of Object.entries(args)) {
    if (
      !(name.endsWith('_refs') || name.endsWith('_ref') || name === 'tier' || name === 'tier_id') ||
      name === 'audit_ref'
    )
      continue;
    for (const value of Array.isArray(v) ? v : [v]) {
      const ref = typeof value === 'string' ? value : value?.ref;
      if (
        typeof ref !== 'string' ||
        collectRefs(ref)[0] !== ref ||
        (value?.kind && kindOfRef(ref) !== value.kind)
      )
        throw notFound();
      refs.push(ref);
    }
  }
  if (!(await owned(client, firm, refs))) throw notFound();
}
