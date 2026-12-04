# 多语种研究资料发布台账

资料中心可以登记原始资料与派生关系、审核限定用途的发布单，以及在上游授权撤回后跟进实际领取者的处置。台账只保存合成资料的标识、摘要和办理记录。工具在受信工作站上使用，由工作站限制数据库、输入材料和归档文件的访问。命令中的人员代号来自本地受信名册，调用者负责确认当事人的身份。

## 运行

使用 Node.js 22.23.4 自带的 SQLite 支持。项目无需第三方包。

```sh
node bin/archive.mjs --help
npm run acceptance
npm run acceptance:scope
npm test
npm run build
```

验收脚本通过 CLI 在临时数据库中走一次授权、领取、撤回、处置与复核。`acceptance:scope` 额外走查有生效时间的部分撤回（含等待期整单撤回不重复处置）。示例中的全部资料均为合成数据。

## 日常办理

1. 用 `init` 导入名册。名册包含资料集、可用语种、各语种的最低独立来源数和人员职责。操作需指定账本、人员、UTC 时间、请求号及 JSON 文件。单独的 `-` 表示从标准输入读取 JSON。
2. 编辑人员用 `submit` 登记 `node`。原始资料没有父项，译文和对齐结果引用已登记的父项。派生资料共享同一原始来源时，在语种覆盖中只计一次。
3. 权限管理员用 `grant` 授权原始资料。每份授权记录用途、接收方、起止时间及是否允许派生使用。发布期内，每位接收方对全部相关原始资料都需要有效授权。
4. 编辑人员通过 `preview` 查询拟发布资料的资格，然后以 `propose-release` 固定发布范围和授权依据。独立审核员提交 `approve-release` 时需提交原发布单的 `seal`。编辑在起效后办理 `publish-release`。接收方提交 `collect` 后可用 `packet` 查询自己的清单摘要。
5. 管理员可撤回授权、隔离上游资料或撤回发布。到期清理由 `process-expired` 分批办理。停用通知只发给已领取者。接收方提交 `ack-stop`，审核员以 `review-stop` 独立处理。退回后可用 `resubmit-stop` 提交新证据，已有回证和决定按办理顺序保留。
6. 需要在约定时刻只撤回某一小组对某来源、某用途的原始或派生使用时，权限管理员先提交 `schedule-scope-withdrawal`（别名 `withdraw-scope`、`partial-withdrawal`、`scope-revoke` 等）登记一张有 `effectiveAt` 的范围撤回单，范围严格按 `source`、`purpose`、`recipients` 与 `usage`（`original`/`derivative`/`both`）确定。值班员在生效前用 `preview-scope-withdrawal`（或既有 `preview-stop` 的 `kind:"scope"`）核对拟受影响发布、固定授权链与每份领取记录。到达生效时刻后由 `process-scope-withdrawals`（别名 `process-partial-withdrawals` 等）按资料集分批办理：只给范围命中且已经实际领取、尚无停用记录的副本开启与既有 `ack-stop`/`review-stop` 同形的停用待办；生效后受影响接收方对包含对应原始/派生结果的发布单领取会被 `no_current_access` 拒绝，范围外小组与纯原始资料单不受影响，原始用途的独立授权继续适用。等待生效期间若已发生整单撤回（`withdraw-release`、`withdraw-grant` 等），批处理对已有停用记录的副本只记 `already_stopped`，不重复开启处置。范围撤回是独立于授权的限制层：之后新登记的许可不会恢复已关停副本。同一请求号与原 JSON 的重试、日志重放与归档恢复都得到相同结论。

查询文件使用 `{ "view": "...", "args": { ... } }`。接收方可通过 `notice-inbox` 查看自己的待办，审核台账的人员可以查询 `pending-stops` 和 `receipt-matrix`。有权限的人员可以按发布单与接收方查询 `resolution-history`。范围撤回单可用 `scope-withdrawals` 列表（可按 `collection`、`status` 筛选），用 `preview-scope-withdrawal` 查看单张撤回的实时影响与传播结果。带分页的查询可接收 `limit` 和 `after`，从返回的 `next` 继续。各项输入示例见 `examples/scenario.mjs`、`examples/acceptance.mjs` 与 `examples/scope-acceptance.mjs`（`npm run acceptance:scope` 走查部分撤回全流程）。

## 核验与恢复

- `verify-packet` 对照已发放记录核验持有的清单，分别报告原发放来源和现行资格。撤回后原清单仍有可验证的发放记录；部分撤回生效后，`current` 按清单上的接收方与范围分别判定为 false，并在 `scopeBlocks`/`notice` 中说明命中的范围撤回与停用状态，`issuedAt` 标明实际领取时刻。
- `as-known` 允许全局审计人员按日志位置查询当时可知的状态，以调查授权和审核决定。
- `audit` 重放日志并核对派生状态。若原日志可核验，`rebuild` 可重建派生状态。审计人员也可以用 `verify-state` 检查来源、发布范围和回证关系。
- `export` 导出日志前缀。独立保存 `audit` 提供的检查点位置和哈希，再将其整理成只含 `position` 与 `head` 的 JSON 文件。`restore` 用该文件核验归档并恢复到空台账。怀疑原日志损坏时，应使用此前独立留存的检查点与归档。
- 同一人员可用原请求号和原 JSON 重试既有办理。错误在标准错误流返回 JSON，业务拒绝退出码为 1，审计发现派生状态异常时相应检查退出码为 2。
