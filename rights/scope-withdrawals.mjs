import { allowedRoles, collectionOf, purposes } from './registry.mjs';
import { clock, day, id, ids, integer, own, pick, requireFact, text } from './values.mjs';
import { nodeOf } from '../lineage/nodes.mjs';
import { recheck } from '../lineage/vetting.mjs';
import { releaseStatus } from '../distribution/outbox.mjs';

// 部分撤回（范围撤回）的使用维度：原始使用 / 派生使用 / 两者。
export const scopeUsages = ['original', 'derivative', 'both'];

export function scopeRevocationOf(state, key) {
  const record = own(state.scopeRevocations ?? {}, id(key, '范围撤回单'));
  requireFact(record, 'unknown_scope_withdrawal', '没有此范围撤回单');
  return record;
}

// 撤回范围中的“原始/派生”维度与发布单固定授权链上的 derivative 标记对照。
// pinned.authorizations 中每条 link 的 derivative 表示该来源在本包内是否经由派生结果使用。
export function usageMatches(usage, derivative) {
  if (usage === 'both') return true;
  if (usage === 'derivative') return derivative === true;
  return derivative === false;
}

// 返回某张发布单中落入撤回范围的固定授权链（来源、用途、接收小组、原始/派生）。
export function revocationMatchesRelease(rev, item, recipient = null) {
  const hits = [];
  if (item.purpose !== rev.purpose) return hits;
  for (const link of item.pinned.authorizations) {
    if (link.source !== rev.source) continue;
    if (!rev.recipients.includes(link.recipient)) continue;
    if (recipient !== null && link.recipient !== recipient) continue;
    if (!usageMatches(rev.usage, link.derivative)) continue;
    hits.push({ link, recipient: link.recipient });
  }
  return hits;
}

// 当前时点对某个接收方仍然生效的范围阻断（到达生效时刻即计入，与是否已批处理无关）。
export function scopeBlocksFor(state, item, recipient, at) {
  const blocks = [];
  for (const rev of Object.values(state.scopeRevocations ?? {})) {
    if (rev.effectiveAt > at || !rev.recipients.includes(recipient)) continue;
    const hits = revocationMatchesRelease(rev, item, recipient);
    if (hits.length) {
      blocks.push({
        kind: 'scope_withdrawal', reference: rev.id, status: rev.status,
        source: rev.source, purpose: rev.purpose, usage: rev.usage,
        effectiveAt: rev.effectiveAt, derivative: hits[0].link.derivative,
      });
    }
  }
  return blocks;
}

// 某接收方在某时刻对一张发布单是否仍有现行领取/使用资格：
// 发布阶段、时间窗、固定授权与隔离复核，加上按范围生效的部分撤回层。
export function recipientCurrent(state, item, recipient, at) {
  const stage = releaseStatus(state, item, at);
  return stage === 'published' && at >= item.starts && recheck(state, item).ok &&
    scopeBlocksFor(state, item, recipient, at).length === 0;
}

function readOrder(raw) {
  requireFact(raw && typeof raw === 'object' && !Array.isArray(raw), 'bad_object', '操作材料须为 JSON 对象');
  const sourceValue = raw.source ?? raw.sourceId ?? raw.node;
  const purpose = pick(raw.purpose, purposes, '用途');
  let recipientsValue = raw.recipients ?? raw.recipient ?? raw.groups ?? raw.group;
  if (typeof recipientsValue === 'string') recipientsValue = [recipientsValue];
  const recipients = ids(recipientsValue, 1, 40);
  let usage = raw.usage ?? raw.use ?? raw.usageKind ?? raw.kindOfUse;
  if (usage === undefined && typeof raw.derivative === 'boolean') {
    usage = raw.derivative ? 'derivative' : 'original';
  }
  usage = pick(usage, scopeUsages, '原始或派生使用范围');
  const effectiveAt = clock(raw.effectiveAt ?? raw.effective ?? raw.effectiveTime ?? raw.starts);
  const reason = text(raw.reason ?? raw.note ?? '按约定范围撤回部分使用', '撤回原因');
  return { sourceValue, purpose, recipients, usage, effectiveAt, reason };
}

// 管理员（steward）登记一张“有生效时刻的部分撤回单”。登记后只形成预定范围，
// 到生效时刻由 process-scope-withdrawals 分批办理透传停用待办。
export function scheduleScopeWithdrawal(state, actor, raw, context) {
  const order = readOrder(raw);
  const source = nodeOf(state, order.sourceValue);
  requireFact(source.form === 'source', 'source_required', '范围撤回只能按原始资料来源确定');
  allowedRoles(state, actor, source.collection, ['steward']);
  for (const recipient of order.recipients) {
    allowedRoles(state, recipient, source.collection, ['recipient']);
  }
  requireFact(order.effectiveAt >= context.now, 'scope_effective_time', '撤回生效时刻不能早于办理时刻');
  requireFact(order.effectiveAt <= context.now + 400 * day, 'scope_effective_time', '撤回生效时间超出可登记范围');
  state.scopeRevocations ??= {};
  const rev = {
    id: context.request,
    source: source.id,
    collection: source.collection,
    purpose: order.purpose,
    recipients: order.recipients,
    usage: order.usage,
    effectiveAt: order.effectiveAt,
    reason: order.reason,
    by: actor,
    recordedAt: context.now,
    status: 'scheduled',
    activatedAt: null,
    activatedBy: null,
    processNote: null,
    propagations: [],
  };
  requireFact(!own(state.scopeRevocations, rev.id), 'request_reuse', '请求号已用于其他台账事项');
  state.scopeRevocations[rev.id] = rev;
  const matches = collectMatches(state, rev);
  return {
    id: rev.id, status: 'scheduled', source: rev.source, purpose: rev.purpose,
    recipients: rev.recipients, usage: rev.usage, effectiveAt: rev.effectiveAt,
    affectedReleases: [...new Set(matches.map((entry) => entry.release))].sort(),
    collectedCopies: matches.filter((entry) => entry.delivered).length,
  };
}

function collectMatches(state, rev) {
  const found = [];
  for (const item of Object.values(state.releases)) {
    for (const hit of revocationMatchesRelease(rev, item)) {
      const delivery = own(item.deliveries, hit.recipient);
      found.push({ release: item.id, recipient: hit.recipient, link: hit.link, delivered: Boolean(delivery) });
    }
  }
  return found;
}

// 把一张到期的范围撤回单落到实际领取副本上：只给“已实际领取且尚无停用记录”的
// 受影响副本开启与既有 stop 工作流同形的停用待办；已有整单停用的副本不重复处置。
function activateRevocation(state, rev, now, actor, note) {
  const propagations = [];
  const notified = [];
  const skipped = [];
  for (const item of Object.values(state.releases)) {
    const hits = revocationMatchesRelease(rev, item);
    for (const { recipient } of hits) {
      const delivery = own(item.deliveries, recipient);
      if (!delivery) {
        propagations.push({ release: item.id, recipient, result: 'not_collected' });
        continue;
      }
      if (delivery.stop) {
        propagations.push({
          release: item.id, recipient, result: 'already_stopped',
          stopAt: delivery.stop.at, cause: delivery.stop.cause ?? null,
          reference: delivery.stop.reference ?? null,
        });
        skipped.push({ release: item.id, recipient, reason: 'already_stopped',
          cause: delivery.stop.cause ?? null, reference: delivery.stop.reference ?? null });
        continue;
      }
      const stop = {
        at: now,
        cause: 'scope-withdrawal',
        reference: rev.id,
        scope: {
          revocation: rev.id, source: rev.source, purpose: rev.purpose,
          usage: rev.usage, effectiveAt: rev.effectiveAt,
        },
        response: null,
        previous: [],
      };
      delivery.stop = stop;
      propagations.push({ release: item.id, recipient, result: 'notified', stopAt: now, reference: rev.id });
      notified.push({ release: item.id, recipient, stopAt: now });
    }
  }
  rev.propagations = propagations;
  rev.status = 'active';
  rev.activatedAt = now;
  rev.activatedBy = actor;
  rev.processNote = note;
  return {
    id: rev.id, status: 'active', effectiveAt: rev.effectiveAt,
    releases: [...new Set(propagations.map((row) => row.release))].sort(),
    notified, skipped,
    notCollected: propagations.filter((row) => row.result === 'not_collected')
      .map((row) => ({ release: row.release, recipient: row.recipient })),
  };
}

export function processScopeWithdrawals(state, actor, raw, context) {
  requireFact(raw && typeof raw === 'object' && !Array.isArray(raw), 'bad_object', '操作材料须为 JSON 对象');
  const group = collectionOf(state, raw.collection ?? raw.collectionId);
  allowedRoles(state, actor, group.id, ['steward']);
  const noteValue = raw.note ?? raw.reason ?? '范围撤回到达生效时刻，分批办理';
  const note = typeof noteValue === 'string' ? text(noteValue, '办理说明') : '范围撤回到达生效时刻，分批办理';
  const after = raw.after === undefined || raw.after === null ? '' : id(raw.after, '游标');
  const limit = integer(raw.limit ?? raw.batch ?? 40, 1, 100, '每批数量');
  const due = Object.values(state.scopeRevocations ?? {})
    .filter((rev) => rev.collection === group.id && rev.status === 'scheduled' &&
      rev.effectiveAt <= context.now && rev.id > after)
    .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  const processed = [];
  for (const rev of due.slice(0, limit)) {
    processed.push(activateRevocation(state, rev, context.now, actor, note));
  }
  return {
    collection: group.id, processed,
    next: due.length > limit ? processed.at(-1).id : null,
  };
}

export function stopStatusOf(stop) {
  if (!stop) return 'no_stop';
  if (!stop.response) return 'waiting';
  if (!stop.response.review) return 'review';
  return stop.response.review.decision === 'accept' ? 'accepted' : 'rejected';
}

// 生效前核对用：实时计算拟受影响发布、范围维度与每份领取记录。
export function buildScopePreview(state, rev, at) {
  const rows = [];
  const totals = { releases: 0, links: 0, collectedCopies: 0, wouldNotify: 0,
    alreadyStopped: 0, uncollected: 0, verified: 0, proposed: 0, approved: 0, published: 0,
    withdrawn: 0, expired: 0, denied: 0 };
  for (const item of Object.values(state.releases)) {
    const hits = revocationMatchesRelease(rev, item);
    if (!hits.length) continue;
    totals.releases += 1;
    const stage = releaseStatus(state, item, at);
    totals[stage] = (totals[stage] ?? 0) + 1;
    const byRecipient = new Map();
    for (const hit of hits) {
      totals.links += 1;
      const entry = byRecipient.get(hit.recipient) ?? { recipient: hit.recipient, links: [] };
      entry.links.push({ source: hit.link.source, derivative: hit.link.derivative, grant: hit.link.grant });
      byRecipient.set(hit.recipient, entry);
    }
    const copies = [];
    const delivered = [];
    const possible = [];
    const verified = [];
    const wouldNotify = [];
    for (const recipient of [...byRecipient.keys()].sort((a, b) => a < b ? -1 : 1)) {
      const delivery = own(item.deliveries, recipient);
      if (delivery) {
        delivered.push(recipient);
        totals.collectedCopies += 1;
        if (delivery.verified) { verified.push(recipient); totals.verified += 1; }
        if (delivery.stop) totals.alreadyStopped += 1;
        else { wouldNotify.push(recipient); totals.wouldNotify += 1; }
        copies.push({
          recipient, collected: delivery.collected, digest: delivery.digest,
          verified: delivery.verified?.at ?? null,
          stopAt: delivery.stop?.at ?? null,
          stopCause: delivery.stop?.cause ?? null,
          stopReference: delivery.stop?.reference ?? null,
          scopeRevocation: delivery.stop?.scope?.revocation ?? null,
          stopStatus: stopStatusOf(delivery.stop),
        });
      } else {
        possible.push(recipient);
        totals.uncollected += 1;
        copies.push({ recipient, collected: null, digest: null, verified: null,
          stopAt: null, stopCause: null, stopReference: null, scopeRevocation: null, stopStatus: 'no_collection' });
      }
    }
    rows.push({
      id: item.id, collection: item.collection, purpose: item.purpose, stage,
      links: [...byRecipient.values()].map((entry) => ({ recipient: entry.recipient, links: entry.links }))
        .sort((a, b) => a.recipient < b.recipient ? -1 : 1),
      delivered: delivered.sort(), possible: possible.sort(), verified: verified.sort(),
      wouldNotify: wouldNotify.sort(), copies,
    });
  }
  return { rows: rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0), totals };
}
