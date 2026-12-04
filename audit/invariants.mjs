import { packet } from '../distribution/receipts.mjs';
import { closure } from '../lineage/nodes.mjs';
import { recheck } from '../lineage/vetting.mjs';
import { globalAudit } from '../rights/registry.mjs';
import { hash, own } from '../rights/values.mjs';

function checkNode(state, node, issue) {
  const parents = node.parents.map((parent) => own(state.nodes, parent));
  if (parents.some((parent) => !parent || parent.depth >= node.depth || parent.collection !== node.collection)) {
    issue('lineage', '父资料不存在、范围不同或深度次序错误');
    return;
  }
  const expected = node.form === 'source' ? [node.id] : [...new Set(parents.flatMap((parent) => parent.sources))].sort();
  if (hash(expected) !== hash(node.sources)) issue('sources', '独立来源集合与上游不符');
  const current = own(state.holds, node.id);
  if (current && hash(current) !== hash(own(state.holdHistory, current.id) ?? null)) {
    issue('hold_history', '现行隔离与其历史凭据不同');
  }
}

function checkStop(stop, issue) {
  const earlier = stop.previous ?? [];
  const attempts = stop.response ? [...earlier, stop.response] : earlier;
  let earliest = stop.at;
  const seen = new Set();
  for (const [index, attempt] of attempts.entries()) {
    if (attempt.observed < earliest || attempt.at < attempt.observed ||
      (attempt.review && attempt.review.at < attempt.at)) {
      issue('stop_timeline', '处置回证与复核的时间次序不符');
    }
    if (seen.has(attempt.reference)) issue('stop_reference', '同一领取物重复使用处置回证');
    if (index < earlier.length && attempt.review?.decision !== 'reject') {
      issue('stop_review', '已被替代的回证缺少退回复核');
    }
    seen.add(attempt.reference);
    earliest = attempt.review?.at ?? attempt.at;
  }
}

function checkScopeRevocation(state, rev, issue) {
  const source = own(state.nodes, rev.source);
  if (!source || source.form !== 'source' || source.collection !== rev.collection) {
    issue('scope_source', '范围撤回引用的原始来源无效');
  }
  if (!Array.isArray(rev.recipients) || !rev.recipients.length ||
    rev.recipients.some((recipient) => {
      const person = own(state.registry.people, recipient);
      return !person || !person.collections.includes(rev.collection) || !person.roles.includes('recipient');
    })) {
    issue('scope_recipient', '范围撤回接收小组不在资料集接收名册内');
  }
  if (!['original', 'derivative', 'both'].includes(rev.usage)) issue('scope_usage', '范围撤回的原始/派生维度无效');
  if (!['scheduled', 'active'].includes(rev.status)) issue('scope_status', '范围撤回单状态无效');
  if (rev.status === 'active') {
    if (!Number.isFinite(rev.activatedAt) || rev.activatedAt < rev.recordedAt || rev.effectiveAt > rev.activatedAt) {
      issue('scope_activation', '范围撤回的生效与办理时间次序错误');
    }
    for (const row of rev.propagations ?? []) {
      const item = own(state.releases, row.release);
      const delivery = item ? own(item.deliveries, row.recipient) : null;
      if (row.result === 'notified') {
        if (!delivery?.stop || delivery.stop.cause !== 'scope-withdrawal' ||
          delivery.stop.reference !== rev.id || delivery.stop.at !== rev.activatedAt ||
          delivery.stop.scope?.revocation !== rev.id) {
          issue('scope_propagation', '范围停用未透传到对应实际领取回执');
        }
      } else if (row.result === 'already_stopped') {
        if (!delivery?.stop) issue('scope_propagation', '记录为已停用但领取回执缺少停用记录');
      } else if (row.result === 'not_collected' && delivery) {
        issue('scope_propagation', '未领取的副本不应产生传播记录');
      }
    }
  }
}

function checkRelease(state, release, issue) {
  const target = Object.fromEntries(
    ['collection', 'purpose', 'recipients', 'items', 'languages', 'starts', 'ends']
      .map((key) => [key, release[key]]));
  if (release.seal !== hash({ target, pinned: release.pinned })) issue('release_seal', '批准范围摘要不符');
  if (release.items.some((key) => !own(state.nodes, key))) {
    issue('release_item', '发布单引用了不存在的资料');
    return;
  }
  const scope = closure(state, release.items).map((node) => node.id);
  if (hash(scope) !== hash(release.pinned.graph)) issue('release_lineage', '固定图范围与原资料链不同');
  if (release.pinned.authorizations.some((link) => !own(state.grants, link.grant))) {
    issue('release_grant', '发布单引用了不存在的授权');
  } else if (!release.invalidated && release.approved?.decision !== 'deny' && release.ends > state.at &&
    !recheck(state, release).ok) {
    issue('unpropagated_stop', '当前发布未记录应有的撤回');
  }
  for (const [recipient, delivery] of Object.entries(release.deliveries)) {
    if (!release.published || !release.recipients.includes(recipient) ||
      packet(state, release, recipient).digest !== delivery.digest) {
      issue('delivery', '领取者或文件摘要不在原发布范围');
    }
    const stop = delivery.stop ?? null;
    if (release.invalidated) {
      // 整单撤回：每份领取副本的现行停用记录都必须与整单决定同时刻且为整单原因。
      if (!stop || stop.at !== release.invalidated.at || stop.scope) {
        issue('delivery_stop', '停用决定未透传到实际领取回执');
      }
    } else if (stop) {
      // 未整单撤回时，现行 stop 只能来自按范围生效的部分撤回。
      if (stop.cause !== 'scope-withdrawal' || !stop.scope) {
        issue('delivery_stop', '缺少整单撤回却存在整单停用记录');
      } else {
        const rev = own(state.scopeRevocations, stop.scope.revocation);
        if (!rev || stop.reference !== rev.id || stop.at !== rev.activatedAt ||
          !rev.recipients.includes(recipient) || rev.source !== stop.scope.source ||
          rev.purpose !== stop.scope.purpose || rev.usage !== stop.scope.usage) {
          issue('scope_stop', '领取回执上的范围停用与撤回单不符');
        }
      }
    }
    if (stop) checkStop(stop, issue);
    for (const archived of delivery.stopHistory ?? []) checkStop(archived, issue);
  }
}

export function inspectState(state, actor) {
  globalAudit(state, actor);
  const issues = [];
  for (const item of Object.values(state.nodes)) {
    checkNode(state, item, (field, description) => issues.push({ id: item.id, field, description }));
  }
  for (const item of Object.values(state.releases)) {
    checkRelease(state, item, (field, description) => issues.push({ id: item.id, field, description }));
  }
  for (const rev of Object.values(state.scopeRevocations ?? {})) {
    checkScopeRevocation(state, rev, (field, description) => issues.push({ id: rev.id, field, description }));
  }
  return { status: issues.length ? 'inconsistent' : 'consistent', issues,
    nodes: Object.keys(state.nodes).length, releases: Object.keys(state.releases).length,
    scopeWithdrawals: Object.keys(state.scopeRevocations ?? {}).length };
}
