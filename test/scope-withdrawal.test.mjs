import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { at, grant, temp } from '../examples/scenario.mjs';
import { inspectState } from '../audit/invariants.mjs';
import { query } from '../audit/views.mjs';
import { checkPacket } from '../distribution/verification.mjs';
import { ArchiveLedger } from '../journal/sqlite.mjs';
import { setup } from './setup.mjs';

const collection = { collection: 'readings' };
const scopeOrder = (overrides = {}) => ({
  kind: 'schedule-scope-withdrawal', source: 'source-fr', purpose: 'comparison',
  recipients: ['east'], usage: 'derivative', effectiveAt: at(15),
  reason: '来源方要求停止东侧小组的派生使用', ...overrides,
});
const runScope = (note = '到达约定时刻，分批办理') => ({
  kind: 'process-scope-withdrawals', collection: 'readings', note,
});

test('time-effective derivative partial withdrawal splits one release by group and usage', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  f.ingest();
  f.authorize();
  // 原始用途的独立授权：仅覆盖 east 的原始使用，不覆盖派生。
  f.write('fr-original', 'steward', 4, grant('source-fr', { recipients: ['east'], derivatives: false }));

  const mixed = f.propose('mixed', 6);
  const original = f.propose('original', 6, { items: ['source-fr'], languages: ['fr'] });
  // 第二张同范围混合单：east 从未领取，用来核对“只对实际领取副本生成待办”。
  const mixedFresh = f.propose('mixed-fresh', 6, { note: '另一张含派生结果的混合单' });
  for (const release of [mixed, original, mixedFresh]) f.approve(release, 7);
  for (const release of [mixed, original, mixedFresh]) f.publish(release, 10);

  const eastMixed = f.collect(mixed, 'east', 11);
  const westMixed = f.collect(mixed, 'west', 11);
  const eastMixedPacket = f.read('packet', { release: mixed.id }, 11, 'east');
  const westMixedPacket = f.read('packet', { release: mixed.id }, 11, 'west');
  assert.equal(eastMixedPacket.digest, eastMixed.digest);
  assert.equal(westMixedPacket.digest, westMixed.digest);

  // 生效前登记：预定范围只命中派生链接，纯原始单不在范围内。
  const scheduled = f.submit('scope-plan', 'steward', 12, scopeOrder());
  assert.equal(scheduled.answer.status, 'scheduled');
  assert.deepEqual(scheduled.answer.affectedReleases, ['mixed', 'mixed-fresh']);
  assert.equal(scheduled.answer.collectedCopies, 1);

  const preview = f.read('preview-scope-withdrawal', { id: 'scope-plan' }, 13, 'steward');
  assert.equal(preview.status, 'scheduled');
  assert.equal(preview.due, false);
  assert.deepEqual(preview.scope.recipients, ['east']);
  assert.equal(preview.scope.usage, 'derivative');
  assert.deepEqual(preview.items.map((row) => row.id), ['mixed', 'mixed-fresh']);
  const mixedRow = preview.items.find((row) => row.id === 'mixed');
  assert.equal(mixedRow.stage, 'published');
  assert.deepEqual(mixedRow.wouldNotify, ['east']);
  const eastCopy = mixedRow.copies.find((row) => row.recipient === 'east');
  assert.equal(eastCopy.collected, Date.parse(at(11)));
  assert.equal(eastCopy.digest, eastMixed.digest);
  const freshRow = preview.items.find((row) => row.id === 'mixed-fresh');
  assert.deepEqual(freshRow.possible, ['east']);
  assert.equal(freshRow.copies[0].stopStatus, 'no_collection');
  assert.equal(f.read('scope-withdrawals', collection, 13).total, 1);
  const legacyPreview = f.read('preview-stop', { kind: 'scope', id: 'scope-plan' }, 13, 'steward');
  assert.equal(legacyPreview.totals.copies, 1);
  assert.deepEqual(legacyPreview.items.map((row) => row.id), ['mixed', 'mixed-fresh']);

  // 重试同一请求号与同一材料得到同一结论，不产生第二条台账事件。
  const retrySchedule = f.submit('scope-plan', 'steward', 12, scopeOrder());
  assert.equal(retrySchedule.duplicate, true);
  assert.equal(retrySchedule.head, scheduled.head);

  // 生效时刻批处理：只为 east 已领取的 mixed 副本开启停用待办。
  const run1 = f.submit('scope-run', 'steward', 15, runScope());
  const batch = run1.answer;
  assert.equal(batch.next, null);
  assert.equal(batch.processed.length, 1);
  const activated = batch.processed[0];
  assert.equal(activated.id, 'scope-plan');
  assert.deepEqual(activated.notified, [{ release: 'mixed', recipient: 'east', stopAt: Date.parse(at(15)) }]);
  assert.deepEqual(activated.skipped, []);
  assert.deepEqual(activated.notCollected, [{ release: 'mixed-fresh', recipient: 'east' }]);
  const retryRun = f.submit('scope-run', 'steward', 15, runScope());
  assert.equal(retryRun.duplicate, true);
  assert.equal(retryRun.head, run1.head);
  // 受影响小组不能再领取含派生结果的原包（同一 no_current_access 入口；用新请求号发起领取）。
  assert.throws(() => f.write('recollect-east-mixed-15', 'east', 15, { kind: 'collect', release: mixed.id }),
    { code: 'no_current_access' });
  // 范围外的 west 仍可用原来的发布单领取（新请求通过资格校验）。
  const westAgain = f.write('recollect-west-mixed-15', 'west', 15, { kind: 'collect', release: mixed.id });
  assert.equal(westAgain.status, 'collected');
  // 再跑一批（新请求）也不会重复开启。
  const secondRun = f.write('scope-run-again', 'steward', 15, runScope('重复办理无新增'));
  assert.deepEqual(secondRun.processed, []);
  // east 仍可领取纯原始资料单：原始用途的独立授权继续适用。
  const eastOriginal = f.collect(original, 'east', 16);
  const originalPacket = f.read('packet', { release: original.id }, 16, 'east');
  assert.equal(originalPacket.digest, eastOriginal.digest);
  const westOriginal = f.collect(original, 'west', 16);
  assert.ok(westOriginal.digest);

  // 审核队列与接收方收件箱只出现真正开启的那份待办。
  const pending = f.read('pending-stops', collection, 16);
  assert.equal(pending.total, 1);
  assert.equal(pending.items[0].id, 'mixed');
  assert.equal(pending.items[0].cause, 'scope-withdrawal');
  assert.equal(pending.items[0].scope.revocation, 'scope-plan');
  assert.deepEqual(pending.items[0].outstanding, [{ id: 'east', status: 'waiting' }]);
  const eastInbox = f.read('notice-inbox', collection, 16, 'east');
  assert.equal(eastInbox.total, 1);
  assert.equal(eastInbox.items[0].id, 'mixed');
  assert.equal(eastInbox.items[0].cause, 'scope-withdrawal');
  assert.equal(eastInbox.items[0].scope.source, 'source-fr');
  assert.equal(eastInbox.items[0].scope.usage, 'derivative');
  assert.equal(f.read('notice-inbox', collection, 16, 'west').total, 0);
  const eastDeliveries = f.read('my-deliveries', collection, 16, 'east').items;
  assert.equal(eastDeliveries.find((row) => row.id === 'mixed').current, false);
  assert.equal(eastDeliveries.find((row) => row.id === 'original').current, true);
  const westDeliveries = f.read('my-deliveries', collection, 16, 'west').items;
  assert.equal(westDeliveries.find((row) => row.id === 'mixed').current, true);
  const matrix = f.read('receipt-matrix', { release: mixed.id }, 16);
  assert.deepEqual(matrix.counts, { stop_notice: 1, awaiting_collection_proof: 1 });

  // 已发放清单的原摘要仍可核验：分清何时发过、现在是否可用。
  const verifiedOld = f.check(eastMixedPacket, 16, 'audit');
  assert.equal(verifiedOld.issued, true);
  assert.equal(verifiedOld.current, false);
  assert.equal(verifiedOld.issuedAt, Date.parse(at(11)));
  assert.equal(verifiedOld.scopeBlocks[0].reference, 'scope-plan');
  assert.equal(f.check(westMixedPacket, 16, 'audit').current, true);
  assert.equal(f.check(originalPacket, 17, 'east').current, true);

  // 接收方与审核员沿用既有 ack-stop / review-stop 入口完成处置。
  const ack = f.write('scope-ack', 'east', 17, {
    kind: 'ack-stop', release: mixed.id, digest: eastMixedPacket.digest,
    mode: 'sealed', reference: 'scope-receipt-1', observed: at(17),
  });
  assert.equal(ack.status, 'awaiting_review');
  const review = f.write('scope-review', 'reviewer', 18, {
    kind: 'review-stop', release: mixed.id, recipient: 'east',
    reference: 'scope-receipt-1', note: '回证与实际封存一致', decision: 'accept',
  });
  assert.equal(review.status, 'confirmed_stopped');
  const history = f.read('resolution-history', { release: mixed.id, recipient: 'east' }, 18, 'east');
  assert.equal(history.status, 'accepted');
  assert.equal(history.history[0].review.decision, 'accept');
  assert.equal(f.read('pending-stops', collection, 18).total, 0);

  // 后来登记的许可不能自动恢复已关停的副本，也不能解除范围阻断。
  f.write('fr-later-license', 'steward', 19, grant('source-fr', {
    starts: at(19), ends: at(200), recipients: ['east', 'west'], note: '撤回后另登记的许可',
  }));
  assert.throws(() => f.write('recollect-east-mixed-20', 'east', 20, { kind: 'collect', release: mixed.id }),
    { code: 'no_current_access' });
  const verifiedAfterLicense = f.check(eastMixedPacket, 20, 'audit');
  assert.equal(verifiedAfterLicense.current, false);
  assert.equal(verifiedAfterLicense.stop.review.decision, 'accept');
  assert.equal(f.check(originalPacket, 20, 'east').current, true);

  const state = f.db.state();
  assert.equal(state.releases.mixed.deliveries.east.stop.cause, 'scope-withdrawal');
  assert.equal(state.scopeRevocations['scope-plan'].status, 'active');
  assert.equal(inspectState(state, 'audit').status, 'consistent');
  assert.equal(f.db.audit('audit').status, 'verified');
});

test('whole release withdrawal during the waiting window leaves the already notified group untouched', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const edition = f.basic();
  const copy = f.collect(edition, 'east', 11);
  f.write('scope-plan', 'steward', 12, scopeOrder({ effectiveAt: at(16) }));

  const whole = f.write('whole-release', 'steward', 13, {
    kind: 'withdraw-release', release: edition.id, reason: '等待生效期间整单撤回',
  });
  assert.deepEqual(whole.notified, ['east']);

  const preview = f.read('preview-scope-withdrawal', { id: 'scope-plan' }, 14, 'steward');
  const row = preview.items.find((item) => item.id === edition.id);
  assert.equal(row.stage, 'withdrawn');
  assert.equal(row.copies[0].stopCause, 'release');
  assert.deepEqual(row.wouldNotify, []);

  const batch = f.write('scope-run', 'steward', 16, runScope());
  const activated = batch.processed[0];
  assert.deepEqual(activated.notified, []);
  assert.deepEqual(activated.skipped, [{ release: edition.id, recipient: 'east', reason: 'already_stopped',
    cause: 'release', reference: edition.id }]);

  const state = f.db.state();
  const stop = state.releases[edition.id].deliveries.east.stop;
  assert.equal(stop.cause, 'release');
  assert.equal(stop.reference, edition.id);
  assert.equal(stop.scope, undefined);
  assert.equal(state.scopeRevocations['scope-plan'].propagations[0].result, 'already_stopped');

  const pending = f.read('pending-stops', collection, 16);
  assert.equal(pending.total, 1);
  assert.equal(pending.items[0].id, edition.id);
  assert.deepEqual(pending.items[0].outstanding, [{ id: 'east', status: 'waiting' }]);
  const inbox = f.read('notice-inbox', collection, 16, 'east');
  assert.equal(inbox.total, 1);
  assert.equal(inbox.items[0].cause, 'release');

  // 既有处置入口仍只处理这一条整单停用待办，不产生重复回证位。
  f.write('whole-ack', 'east', 17, { kind: 'ack-stop', release: edition.id, digest: copy.digest,
    mode: 'erased', reference: 'whole-receipt', observed: at(17) });
  f.write('whole-review', 'reviewer', 18, { kind: 'review-stop', release: edition.id, recipient: 'east',
    reference: 'whole-receipt', note: '独立复核通过', decision: 'accept' });
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('grant withdrawal during the waiting window likewise suppresses duplicate scope handling', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const edition = f.basic();
  f.collect(edition, 'east', 11);
  f.write('scope-plan', 'steward', 12, scopeOrder({ effectiveAt: at(16) }));
  const stopped = f.write('grant-stop', 'steward', 13, { kind: 'withdraw-grant', grant: 'fr-right', reason: '整份授权撤回' });
  assert.deepEqual(stopped.stopped, [edition.id]);

  const batch = f.write('scope-run', 'steward', 16, runScope());
  assert.deepEqual(batch.processed[0].notified, []);
  assert.equal(batch.processed[0].skipped[0].cause, 'grant');
  const stop = f.db.state().releases[edition.id].deliveries.east.stop;
  assert.equal(stop.cause, 'grant');
  assert.equal(stop.reference, 'fr-right');
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('the original/derived dimension selects pure original packets and enforces scope permissions', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  f.ingest();
  f.authorize();
  const original = f.propose('orig', 6, { items: ['source-fr'], languages: ['fr'] });
  const mixed = f.propose('mixed', 6);
  f.approve(original, 7);
  f.approve(mixed, 7);
  f.publish(original, 10);
  f.publish(mixed, 10);
  f.collect(original, 'east', 11);

  // 使用别名 kind 登记“仅原始使用”的范围撤回。
  f.write('orig-scope', 'steward', 12, {
    kind: 'withdraw-scope', source: 'source-fr', purpose: 'comparison',
    recipients: ['east'], usage: 'original', effectiveAt: at(13), reason: '停止原始使用',
  });
  const preview = f.read('preview-scope-withdrawal', { id: 'orig-scope' }, 12, 'steward');
  assert.deepEqual(preview.items.map((row) => row.id), ['orig']);

  // 登记阶段的权限与输入校验（失败办理回滚，不改变台账）。
  assert.throws(() => f.write('curator-scope', 'curator', 12, scopeOrder({ effectiveAt: at(20) })),
    { code: 'actor_scope' });
  assert.throws(() => f.write('bad-usage', 'steward', 12,
    scopeOrder({ usage: 'telepathy', effectiveAt: at(20) })), { code: 'bad_choice' });
  assert.throws(() => f.write('bad-source', 'steward', 12,
    scopeOrder({ source: 'aligned', effectiveAt: at(20) })), { code: 'source_required' });
  assert.throws(() => f.write('past-time', 'steward', 12,
    scopeOrder({ effectiveAt: at(11) })), { code: 'scope_effective_time' });
  assert.throws(() => f.read('preview-scope-withdrawal', { id: 'missing' }, 12, 'steward'),
    { code: 'unknown_scope_withdrawal' });

  f.write('orig-run', 'steward', 13, runScope());

  assert.throws(() => f.write('recollect-orig-east-14', 'east', 14, { kind: 'collect', release: original.id }),
    { code: 'no_current_access' });
  // 混合单里的派生使用不在“原始使用”撤回范围内，east 仍可领取。
  const mixedCopy = f.collect(mixed, 'east', 14);
  assert.match(mixedCopy.digest, /^[0-9a-f]{64}$/);

  assert.equal(f.db.audit('audit').status, 'verified');
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('restoring an exported log prefix reproduces the same scope conclusions', () => {
  temp((root) => {
    const file = join(root, 'scope-case.sqlite');
    const f = setup(file);
    try {
      f.ingest();
      f.authorize();
      const mixed = f.propose('mixed', 6);
      f.approve(mixed, 7);
      f.publish(mixed, 10);
      const issued = f.collect(mixed, 'east', 11);
      const packet = f.read('packet', { release: mixed.id }, 11, 'east');
      f.write('scope-plan', 'steward', 12, scopeOrder());
      f.write('scope-run', 'steward', 15, runScope());
      f.write('scope-ack', 'east', 17, { kind: 'ack-stop', release: mixed.id, digest: packet.digest,
        mode: 'sealed', reference: 'restore-receipt', observed: at(17) });
      f.write('scope-review', 'reviewer', 18, { kind: 'review-stop', release: mixed.id, recipient: 'east',
        reference: 'restore-receipt', note: '复核', decision: 'accept' });
      const point = f.db.audit('audit');
      const bundle = f.db.export('audit', point.position);
      assert.equal(issued.digest, packet.digest);

      const restoredFile = join(root, 'restored.sqlite');
      const empty = new ArchiveLedger(restoredFile);
      try {
        const restored = empty.restore('audit', bundle, { position: point.position, head: point.head });
        assert.equal(restored.status, 'restored');
        assert.equal(empty.audit('audit').status, 'verified');
        const state = empty.state();
        assert.equal(state.scopeRevocations['scope-plan'].status, 'active');
        assert.equal(state.releases.mixed.deliveries.east.stop.response.review.decision, 'accept');
        assert.equal(inspectState(state, 'audit').status, 'consistent');
        assert.throws(() => empty.transact('read', () =>
          query(empty.state(), 'east', { view: 'packet', args: { release: 'mixed' } }, at(20))),
        { code: 'no_current_access' });
        const doc = packet;
        const checked = empty.transact('read', () =>
          checkPacket(empty.state(), 'audit', doc, Date.parse(at(20))));
        assert.equal(checked.issued, true);
        assert.equal(checked.current, false);
      } finally {
        empty.close();
      }
    } finally {
      f.db.close();
    }
  });
});

test('purpose and recipient dimensions isolate orders and both-usage covers original and derivative links', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  f.ingest();
  f.authorize();
  f.write('zh-teaching-right', 'steward', 4, grant('source-zh', { purpose: 'teaching' }));

  const comparison = f.propose('cmp', 6);
  const teachingZh = f.propose('teach-zh', 6, { purpose: 'teaching', items: ['source-zh'], languages: ['zh'] });
  f.approve(comparison, 7);
  f.approve(teachingZh, 7);
  f.publish(comparison, 10);
  f.publish(teachingZh, 10);
  f.collect(comparison, 'east', 11);
  f.collect(comparison, 'west', 11);
  f.collect(teachingZh, 'east', 11);

  // 不同用途的范围撤回互不命中。
  f.write('teach-scope', 'steward', 12, {
    kind: 'scope-revoke', source: 'source-zh', purpose: 'teaching',
    recipients: ['east'], usage: 'original', effectiveAt: at(13), reason: '教学原始使用撤回',
  });
  const teachPreview = f.read('scope-preview', { id: 'teach-scope' }, 12, 'steward');
  assert.deepEqual(teachPreview.items.map((row) => row.id), ['teach-zh']);
  f.write('teach-run', 'steward', 13, { kind: 'process-scope-revocations', collection: 'readings' });
  assert.throws(() => f.write('recollect-teach-14', 'east', 14, { kind: 'collect', release: 'teach-zh' }),
    { code: 'no_current_access' });
  const comparisonPacket = f.read('packet', { release: 'cmp' }, 14, 'east');
  assert.match(comparisonPacket.digest, /^[0-9a-f]{64}$/);

  // usage=both 且两个小组：同一对照混合单的两份已领取副本都进入待办。
  f.write('both-scope', 'steward', 14, {
    kind: 'partial-revoke', source: 'source-fr', purpose: 'comparison',
    recipients: ['east', 'west'], usage: 'both', effectiveAt: at(15), reason: '两组该来源全部用法撤回',
  });
  const bothPreview = f.read('partial-withdrawal-preview', { id: 'both-scope' }, 14, 'steward');
  assert.deepEqual(bothPreview.items.map((row) => row.id), ['cmp']);
  assert.deepEqual(bothPreview.items[0].delivered.sort(), ['east', 'west']);
  f.write('both-run', 'steward', 15, { kind: 'process-partial-revocations', collection: 'readings' });

  const pending = f.read('pending-stops', collection, 16);
  const cmpRow = pending.items.find((row) => row.id === 'cmp');
  assert.deepEqual(cmpRow.outstanding.map((row) => row.id).sort(), ['east', 'west']);
  assert.equal(cmpRow.scope.revocation, 'both-scope');
  const teachRow = pending.items.find((row) => row.id === 'teach-zh');
  assert.deepEqual(teachRow.outstanding, [{ id: 'east', status: 'waiting' }]);
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
  assert.equal(f.db.audit('audit').status, 'verified');
});

test('scope processing batches with the same cursor convention as expiry processing', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const edition = f.basic();
  f.collect(edition, 'east', 11);
  for (const id of ['scope-a', 'scope-b', 'scope-c']) {
    f.write(id, 'steward', 12, scopeOrder());
  }
  const batch = (after) => f.write('run-' + (after ?? 'first'), 'steward', 15,
    { kind: 'process-scope-withdrawals', collection: 'readings', limit: 1, note: '分批', ...(after ? { after } : {}) });
  const first = batch(undefined);
  assert.equal(first.processed[0].id, 'scope-a');
  assert.equal(first.next, 'scope-a');
  const second = batch(first.next);
  assert.equal(second.processed[0].id, 'scope-b');
  assert.equal(second.next, 'scope-b');
  const third = batch(second.next);
  assert.equal(third.processed[0].id, 'scope-c');
  assert.equal(third.next, null);
  const state = f.db.state();
  for (const id of ['scope-a', 'scope-b', 'scope-c']) assert.equal(state.scopeRevocations[id].status, 'active');
  assert.equal(inspectState(state, 'audit').status, 'consistent');
});
