import { allowedRoles, collectionOf } from '../rights/registry.mjs';
import { order, pick, requireFact } from '../rights/values.mjs';
import { buildScopePreview, scopeRevocationOf } from '../rights/scope-withdrawals.mjs';
import { selectPage } from './impact.mjs';

// 值班员/审核员在生效前核对一张范围撤回单：拟受影响的发布、范围维度与领取记录。
export function previewScopeWithdrawal(state, actor, raw, at) {
  requireFact(raw && typeof raw === 'object', 'bad_object', '查询参数须为对象');
  const key = raw.id ?? raw.scope ?? raw.withdrawal ?? raw.revocation ?? raw.order;
  const rev = scopeRevocationOf(state, key);
  allowedRoles(state, actor, rev.collection, ['steward', 'auditor']);
  const pageArgs = { limit: raw.limit, after: raw.after };
  const { rows, totals } = buildScopePreview(state, rev, at);
  return {
    id: rev.id, status: rev.status, due: rev.effectiveAt <= at,
    scope: {
      source: rev.source, purpose: rev.purpose, recipients: rev.recipients,
      usage: rev.usage, effectiveAt: rev.effectiveAt,
    },
    reason: rev.reason, by: rev.by, recordedAt: rev.recordedAt,
    activatedAt: rev.activatedAt, activatedBy: rev.activatedBy,
    propagations: rev.propagations, totals,
    ...selectPage(rows, pageArgs),
  };
}

// 台账中登记的全部范围撤回单（可按资料集与状态筛选）。
export function listScopeWithdrawals(state, actor, raw, at) {
  requireFact(raw && typeof raw === 'object', 'bad_object', '查询参数须为对象');
  const group = collectionOf(state, raw.collection ?? raw.collectionId);
  allowedRoles(state, actor, group.id, ['steward', 'auditor']);
  const wanted = raw.status === undefined || raw.status === null ? null :
    pick(raw.status, ['scheduled', 'active'], '撤回单状态');
  const rows = Object.values(state.scopeRevocations ?? {})
    .filter((rev) => rev.collection === group.id && (!wanted || rev.status === wanted))
    .map((rev) => ({
      id: rev.id, source: rev.source, purpose: rev.purpose, recipients: rev.recipients,
      usage: rev.usage, effectiveAt: rev.effectiveAt, reason: rev.reason, by: rev.by,
      recordedAt: rev.recordedAt, status: rev.status, activatedAt: rev.activatedAt,
      notified: rev.propagations.filter((row) => row.result === 'notified').length,
      skipped: rev.propagations.filter((row) => row.result === 'already_stopped').length,
      uncollected: rev.propagations.filter((row) => row.result === 'not_collected').length,
      due: rev.effectiveAt <= at,
    }));
  const counts = {};
  for (const row of Object.values(state.scopeRevocations ?? {}).filter((rev) => rev.collection === group.id)) {
    counts[row.status] = (counts[row.status] ?? 0) + 1;
  }
  return { collection: group.id, counts, ...selectPage(rows, raw) };
}

// 兼容既有 preview-stop 入口：{ view:'preview-stop', args:{ kind:'scope', id } }。
export function previewScopeStop(state, actor, raw, at) {
  requireFact(raw && typeof raw === 'object', 'bad_object', '查询参数须为对象');
  const kind = pick(raw.kind, ['scope', 'partial', 'scope-withdrawal', 'partial-withdrawal', 'revocation'], '停用对象');
  const key = raw.id ?? raw.scope ?? raw.withdrawal ?? raw.revocation;
  const rev = scopeRevocationOf(state, key);
  allowedRoles(state, actor, rev.collection, ['steward', 'auditor']);
  const { rows, totals } = buildScopePreview(state, rev, at);
  const found = rows.map((row) => ({
    id: row.id, purpose: row.purpose, stage: row.stage,
    delivered: row.delivered, possible: row.possible, verified: row.verified,
    scopeRecipients: row.links.map((entry) => entry.recipient).sort(order),
    copies: row.copies,
  }));
  const stopTotals = {
    pendingReview: totals.proposed,
    pendingStart: totals.approved,
    copies: totals.collectedCopies,
    confirmed: totals.verified,
    avoided: totals.uncollected,
    scopeNotified: totals.wouldNotify,
    alreadyStopped: totals.alreadyStopped,
  };
  return { kind: 'scope', id: rev.id, affectedNodes: 1, scope: {
    source: rev.source, purpose: rev.purpose, recipients: rev.recipients, usage: rev.usage,
  }, totals: stopTotals, ...selectPage(found, raw) };
}
