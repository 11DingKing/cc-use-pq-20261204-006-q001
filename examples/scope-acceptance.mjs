import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { at, draft, grant, node, registry, temp } from './scenario.mjs';

// 端到端走查：一张已批准的对照发布单同时发给 east/west 两个小组；
// 管理员登记有生效时刻的部分撤回（来源 source-fr / 用途 comparison / 小组 east / 派生使用），
// 生效后只关停 east 已领取的含派生结果副本，west 与纯原始资料单不受影响；
// 接收方与审核员沿用 ack-stop / review-stop 完成处置；重试与核验结论一致。
const cli = fileURLToPath(new URL('../bin/archive.mjs', import.meta.url));

function harness(folder, name) {
  const ledger = join(folder, name);
  function cliCall(command, actor, args, value, status = 0) {
    const result = spawnSync(process.execPath, [cli, ledger, command, actor, ...args],
      { encoding: 'utf8', input: value === undefined ? undefined : JSON.stringify(value) });
    assert.equal(result.status, status, result.stderr);
    return JSON.parse(status ? result.stderr.split('\n').find((line) => line.startsWith('{')) : result.stdout);
  }
  const submit = (request, actor, minute, material, status = 0) => {
    const response = cliCall('submit', actor, [at(minute), request, '-'], material, status);
    return status ? response : response.answer;
  };
  const query = (actor, minute, view, args, status = 0) =>
    cliCall('query', actor, [at(minute), '-'], { view, args }, status);
  return { ledger, cliCall, submit, query };
}

temp((folder) => {
  const h = harness(folder, 'scope-case.sqlite');
  const { cliCall, submit, query } = h;
  cliCall('init', 'audit', [at(0), 'initialize', '-'], registry());

  // 资料：两个独立原始来源与一个跨语种对齐派生结果。
  submit('source-zh', 'curator', 1, node('zh', 'zh'));
  submit('source-fr', 'curator', 2, node('fr', 'fr'));
  submit('aligned', 'curator', 3, node('alignment', 'zh', ['source-zh', 'source-fr']));

  // 通用对照授权覆盖两个小组的原始与派生使用；另登记 east 的原始用途独立授权。
  submit('zh-right', 'steward', 4, grant('source-zh'));
  submit('fr-right', 'steward', 4, grant('source-fr'));
  submit('fr-original-only', 'steward', 4,
    grant('source-fr', { recipients: ['east'], derivatives: false, note: 'east 原始用途独立授权' }));

  // 同批对照发布单（混合单，含派生对齐结果）发给两个小组。
  const mixed = submit('comparison-pack', 'curator', 6, draft({ note: '两小组对照发布原包' }));
  // 同一来源的纯原始资料单。
  const original = submit('original-pack', 'curator', 6,
    draft({ items: ['source-fr'], languages: ['fr'], note: '纯原始资料单' }));
  submit('review-mixed', 'reviewer', 7,
    { kind: 'approve-release', release: mixed.id, seal: mixed.seal, decision: 'approve', note: '独立复核对照单' });
  submit('review-original', 'reviewer', 7,
    { kind: 'approve-release', release: original.id, seal: original.seal, decision: 'approve', note: '独立复核原始单' });
  submit('publish-mixed', 'curator', 10, { kind: 'publish-release', release: mixed.id });
  submit('publish-original', 'curator', 10, { kind: 'publish-release', release: original.id });

  // 生效前两个小组都实际领取了对照原包。
  submit('collect-mixed-east', 'east', 11, { kind: 'collect', release: mixed.id });
  submit('collect-mixed-west', 'west', 11, { kind: 'collect', release: mixed.id });
  const eastPacket = query('east', 11, 'packet', { release: mixed.id });
  const westPacket = query('west', 11, 'packet', { release: mixed.id });

  // 管理员登记有生效时刻的部分撤回：只停 east 的派生使用，15 分钟时刻生效。
  const scopeOrder = {
    kind: 'schedule-scope-withdrawal', source: 'source-fr', purpose: 'comparison',
    recipients: ['east'], usage: 'derivative', effectiveAt: at(15),
    reason: '来源方约定停止 east 小组的派生使用，原始资料保留',
  };
  const scheduled = cliCall('submit', 'steward', [at(12), 'scope-east-deriv', '-'], scopeOrder);
  assert.equal(scheduled.answer.status, 'scheduled');
  assert.deepEqual(scheduled.answer.affectedReleases, ['comparison-pack']);
  // 同一请求号与同一 JSON 重试：返回原结论与原位置。
  const retrySchedule = cliCall('submit', 'steward', [at(12), 'scope-east-deriv', '-'], scopeOrder);
  assert.equal(retrySchedule.duplicate, true);
  assert.equal(retrySchedule.head, scheduled.head);

  // 值班员生效前核对拟受影响发布、范围与领取记录。
  const preview = query('steward', 13, 'preview-scope-withdrawal', { id: 'scope-east-deriv' });
  assert.equal(preview.due, false);
  assert.deepEqual(preview.scope.recipients, ['east']);
  assert.equal(preview.items[0].id, 'comparison-pack');
  assert.deepEqual(preview.items[0].wouldNotify, ['east']);
  assert.equal(preview.items[0].copies.find((c) => c.recipient === 'east').digest, eastPacket.digest);
  const listed = query('audit', 13, 'scope-withdrawals', { collection: 'readings' });
  assert.equal(listed.items[0].status, 'scheduled');

  // 到达生效时刻：值班员分批办理，只为已实际领取的受影响副本生成停用待办。
  const runMaterial = { kind: 'process-scope-withdrawals', collection: 'readings', note: '到达约定时刻办理' };
  const run1 = cliCall('submit', 'steward', [at(15), 'scope-run-1', '-'], runMaterial);
  assert.equal(run1.answer.processed[0].notified.length, 1);
  assert.equal(run1.answer.processed[0].notified[0].recipient, 'east');
  const retryRun = cliCall('submit', 'steward', [at(15), 'scope-run-1', '-'], runMaterial);
  assert.equal(retryRun.duplicate, true);
  assert.equal(retryRun.head, run1.head);

  // 生效后：east 不能领取含派生结果的对照原包（业务拒绝码与既有领取闸门一致）。
  const blocked = cliCall('submit', 'east', [at(15), 'recollect-east-blocked', '-'],
    { kind: 'collect', release: mixed.id }, 1);
  assert.equal(blocked.code, 'no_current_access');
  // 范围外的 west 仍用原来的发布单领取。
  const westCollect = submit('recollect-west-ok', 'west', 15, { kind: 'collect', release: mixed.id });
  assert.equal(westCollect.status, 'collected');
  // east 仍可凭原始用途的独立授权领取纯原始资料单。
  const eastOriginal = submit('collect-original-east', 'east', 16, { kind: 'collect', release: original.id });
  const eastOriginalPacket = query('east', 16, 'packet', { release: original.id });
  assert.equal(eastOriginalPacket.digest, eastOriginal.digest);
  submit('collect-original-west', 'west', 16, { kind: 'collect', release: original.id });

  // 审核台账与接收方收件箱：只有 east 的一份待办。
  const pending = query('audit', 16, 'pending-stops', { collection: 'readings' });
  assert.equal(pending.items[0].id, 'comparison-pack');
  assert.equal(pending.items[0].cause, 'scope-withdrawal');
  assert.deepEqual(pending.items[0].outstanding, [{ id: 'east', status: 'waiting' }]);
  const eastInbox = query('east', 16, 'notice-inbox', { collection: 'readings' });
  assert.equal(eastInbox.total, 1);
  assert.equal(eastInbox.items[0].scope.usage, 'derivative');
  assert.equal(query('west', 16, 'notice-inbox', { collection: 'readings' }).total, 0);

  // 接收方回证、审核员独立复核，走项目既有办理入口。
  submit('scope-ack-east', 'east', 17, {
    kind: 'ack-stop', release: mixed.id, digest: eastPacket.digest,
    mode: 'sealed', reference: 'scope-desk-receipt', observed: at(17),
  });
  const review = submit('scope-review-east', 'reviewer', 18, {
    kind: 'review-stop', release: mixed.id, recipient: 'east',
    reference: 'scope-desk-receipt', note: '回证与停用措施一致', decision: 'accept',
  });
  assert.equal(review.status, 'confirmed_stopped');

  // 撤回后另登记的许可不能恢复已关停副本。
  submit('fr-later', 'steward', 19, grant('source-fr', {
    starts: at(19), ends: at(200), recipients: ['east', 'west'], note: '后来登记的许可',
  }));
  const stillBlocked = cliCall('submit', 'east', [at(20), 'recollect-east-still', '-'],
    { kind: 'collect', release: mixed.id }, 1);
  assert.equal(stillBlocked.code, 'no_current_access');

  // 核验已发放清单：发放记录与原摘要仍在，当前资格按接收方分别判定。
  const eastVerify = cliCall('verify-packet', 'audit', [at(20), '-'], eastPacket);
  assert.equal(eastVerify.issued, true);
  assert.equal(eastVerify.current, false);
  assert.equal(eastVerify.issuedAt, Date.parse(at(11)));
  assert.equal(eastVerify.stop.review.decision, 'accept');
  assert.equal(cliCall('verify-packet', 'audit', [at(20), '-'], westPacket).current, true);
  assert.equal(cliCall('verify-packet', 'east', [at(20), '-'], eastOriginalPacket).current, true);

  const state = cliCall('verify-state', 'audit', []);
  assert.equal(state.status, 'consistent', JSON.stringify(state.issues));
  const audit = cliCall('audit', 'audit', []);
  assert.equal(audit.status, 'verified');

  console.log(JSON.stringify({
    scenario: 'scope-partial-withdrawal',
    scheduled: scheduled.answer.id,
    effective: run1.answer.processed[0].id,
    notified: pending.items[0].outstanding.length,
    blocked: blocked.code,
    westStillCollectible: westCollect.status,
    eastOriginalStillCollectible: eastOriginal.status,
    eastPacketCurrent: eastVerify.current,
    westPacketCurrent: true,
    review: review.status,
    ledgerPosition: audit.position,
  }));
});

// 第二个台账：等待生效期间若已发生整单撤回，生效批处理不再给已通知小组重复开处置。
temp((folder) => {
  const h = harness(folder, 'whole-wait.sqlite');
  const { cliCall, submit, query } = h;
  cliCall('init', 'audit', [at(0), 'initialize', '-'], registry());
  submit('source-zh', 'curator', 1, node('zh', 'zh'));
  submit('source-fr', 'curator', 2, node('fr', 'fr'));
  submit('aligned', 'curator', 3, node('alignment', 'zh', ['source-fr', 'source-zh']));
  submit('zh-right', 'steward', 4, grant('source-zh'));
  submit('fr-right', 'steward', 4, grant('source-fr'));
  const edition = submit('publication', 'curator', 6, draft());
  submit('reviewed', 'reviewer', 7,
    { kind: 'approve-release', release: edition.id, seal: edition.seal, decision: 'approve', note: '复核' });
  submit('published', 'curator', 10, { kind: 'publish-release', release: edition.id });
  submit('collected-east', 'east', 11, { kind: 'collect', release: edition.id });
  submit('plan-scope', 'steward', 12, {
    kind: 'schedule-scope-withdrawal', source: 'source-fr', purpose: 'comparison',
    recipients: ['east'], usage: 'derivative', effectiveAt: at(16), reason: '预定部分撤回',
  });
  // 等待期间管理员整单撤回发布。
  submit('whole-withdraw', 'steward', 13,
    { kind: 'withdraw-release', release: edition.id, reason: '等待期间整单撤回' });
  const preview = query('steward', 14, 'preview-scope-withdrawal', { id: 'plan-scope' });
  assert.equal(preview.items[0].stage, 'withdrawn');
  assert.deepEqual(preview.items[0].wouldNotify, []);
  const run = cliCall('submit', 'steward', [at(16), 'scope-run', '-'],
    { kind: 'process-scope-withdrawals', collection: 'readings', note: '生效办理' });
  const activated = run.answer.processed[0];
  assert.deepEqual(activated.notified, []);
  assert.equal(activated.skipped[0].cause, 'release');
  const pending = query('audit', 16, 'pending-stops', { collection: 'readings' });
  assert.equal(pending.total, 1);
  assert.deepEqual(pending.items[0].outstanding, [{ id: 'east', status: 'waiting' }]);
  const state = cliCall('verify-state', 'audit', []);
  assert.equal(state.status, 'consistent', JSON.stringify(state.issues));
  console.log(JSON.stringify({ scenario: 'whole-withdrawal-during-wait', skipped: activated.skipped.length,
    outstanding: pending.items[0].outstanding.length, status: state.status }));
});
