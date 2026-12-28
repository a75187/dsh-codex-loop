# `codex_start` 同仓库保护与插件强制轮次实施计划

- 状态：待实施（本文只定义方案与验收标准，不等于已经完成）
- 日期：2026-12-26
- 目标版本：`dsh-codex-loop@0.2.0`
- 范围：第一批改造，只包含“同仓库活动任务保护”和“插件强制管理返工轮次”；独立只读协商工具留给第二批

## 1. 背景与目标

当前 `lib/index.js` 的 `start()` 在发现同仓库活动任务时，会先逐个 `requestStop(..., 'replaced')`，等待宽限期后再强制停止，然后创建新任务。调用方误触一次 `codex_start` 就可能 cancel 正在工作的 Codex。

同时，`round` 是 `codex_start` 的调用方输入：`#makeRun()` 取 `input.round`，没有父任务、根任务或“下一轮必须等于上一轮 + 1”的校验。主代理只能靠提示词自觉维护轮次，新会话、漏传、传错、从旧轮次分叉或重复传 `round: 0` 都可能绕过 `review.maxRounds`。

本批目标：

1. 同仓库已有活动任务时，默认**拒绝新任务且不修改旧任务**；只有显式 `replace: true` 才沿用停止旧任务的路径。
2. 调用方不再提供权威轮次。交付时记录任务谱系，插件根据父任务自动计算 `round`、继承轮次上限，并在创建运行前拒绝超限或非法续轮。
3. 校验失败必须是普通工具调用错误：不创建运行、不写任务记录、不取消旧任务、不触发失败安全闸，也不发送终态通知。

## 2. 明确不做

- 不新增独立只读协商工具（`codex_negotiate` / `codex_review_reopen`），不改变复核、协商和返工候选的判断规则。
- 不把同仓库替换改成排队；本批是“默认拒绝，显式替换”。
- 不做跨 DSH 进程的状态目录锁或分布式计数；当前状态模型本来就是单插件进程内的运行表加持久化 JSON。
- 不改配置页、配置 Schema、复核模型、通知开关，也不自动返工、提交或推送。
- 不尝试根据任务文本猜测是否属于同一条工作；是否是“新任务”由调用方显式声明。

## 3. 工具契约

`codex_start` 保留 `repo`、`task`、`title?`、`model?`、`effort?`，新增两个可选参数：

| 参数 | 类型 | 语义 |
| --- | --- | --- |
| `reworkOf` | string | 继续指定任务的下一轮返工。插件读取该任务，自动算轮次；不能与 `newTask: true` 同时出现 |
| `replace` | boolean，默认 `false` | 同仓库存在活动任务时，是否在用户确认后替换它们。仅在 `replace === true` 时生效 |
| `newTask` | boolean，默认 `false` | 没有 `reworkOf` 时，显式声明创建新任务谱系（`round = 0`） |

`round` 不再用于决定轮次。为了兼容旧主代理，本版本仍保留可选整数 `round`，但它只是“迁移断言”：

- 插件根据是否传入 `reworkOf` 计算本次应有的轮次；
- 传入的 `round` 与计算值相等才可继续，否则报错提示省略 `round` 并改用 `reworkOf`；
- 没有 `reworkOf` 却传 `round > 0` 时拒绝；新任务的 `round: 0` 可被忽略接受；
- 任何情况下都不把调用方传入的 `round` 写入运行记录。

工具描述和 README 不再教调用方传 `round: 上一轮 + 1`，而改为传上一轮 `runId`。下一次版本可考虑移除迁移参数。

### 调用示例

```text
# 仓库还没有历史任务：首次实施
codex_start({ repo, task })

# 仓库已有历史任务，但这是另一件新工作
codex_start({ repo, task, newTask: true })

# 返工：插件自动得到下一轮 round，调用方不算数
codex_start({ repo, task, reworkOf: previousRunId })

# 只有用户确认要打断同仓库旧任务后，才允许
codex_start({ repo, task, newTask: true, replace: true })
```

## 4. 谱系数据模型

运行记录新增或正式持久化以下字段：

| 字段 | 根任务（无 `reworkOf`） | 返工任务（有 `reworkOf`） |
| --- | --- | --- |
| `rootRunId` | 自身 `id` | 父任务的 `rootRunId`（旧记录没有时为父任务自身） |
| `reworkOf` | `null` | 父任务 `id` |
| `round` | `0` | 父任务 `round + 1`，由插件计算 |
| `maxRounds` | 创建时 `config.review.maxRounds` 的快照 | 继承父任务的 `maxRounds`，不重新读配置 |

约束与规则：

- `reworkOf` 是唯一轮次来源；`#makeRun()` 不再接收调用方的轮次。
- 一个父任务最多只能有一个直接子任务。插件通过记录中的 `reworkOf` 反查，不需要额外维护可变计数器。
- 谱系是一条线性链：`root → 返工 1 → 返工 2 → …`。已经有没有子任务的分叉请求应被拒绝，续轮必须引用当前最新叶子任务。
- 父任务必须已终结、在同一规范化仓库，且 `parent.round < parent.maxRounds`。下一轮 `round = parent.round + 1`；如果等于 `maxRounds`，它可以创建并作为最后的 `finalRound` 正常复核，但之后不能再创建子任务。
- `review.maxRounds = N` 表示首次实施 `round 0` 不计入，最多允许 `round 1..N`。父任务在 `round >= maxRounds` 时，任何 `reworkOf` 都直接拒绝。
- 配置中途变化只影响之后的新根任务。已存在谱系始终继承父任务的 `maxRounds`，既不会因调大而延轮，也不会因调小而在链中途变化；工具结果始终展示该任务快照值。
- `publicSnapshot()`、持久化记录和终态 `result` 都包含 `rootRunId`、`reworkOf`、`round`、`maxRounds`，便于 `codex_status` 在运行中也显示谱系。现有 `result.finalRound` 的含义不变：`run.round >= run.maxRounds`。

## 5. `start()` 接收与准入流程

所有拒绝都必须发生在任何 `requestStop()`、`#makeRun()`、`#saveNow()`、`#launch()` 之前。推荐的判定顺序：

1. 基本校验：已有 `repo` / `task` 长度校验、`repo` 是目录并用 `realpath` 规范化。
2. 谱系参数形状：`reworkOf` 存在时去空白后不能为空；不能同时声明 `reworkOf` 与 `newTask: true`。
3. 如果有 `reworkOf`：
   - `this.runs.get(reworkOf)` 必须存在；
   - 必须是终结任务，不能是活动任务（即使用 `replace: true` 也不允许把进行中的轮次当父任务）；
   - 必须与当前规范化 `repo` 命中现有 `sameRepo()`；
   - 不能已有直接子任务；报错中包含已存在的子 `runId`；
   - 父任务 `round < maxRounds`，否则报“已达最大返工轮次”；
   - 计算 `round = parent.round + 1`、`rootRunId = parent.rootRunId || parent.id`、`maxRounds = parent.maxRounds`。
4. 如果没有 `reworkOf`，先检查同一规范化仓库的 `#active()`：
   - 有活动任务且 `replace !== true`：先报同仓库冲突，不要此时用“历史任务需要 `newTask`”掩盖冲突。错误列出活动任务的 `runId` / 状态，明确“未创建新任务，也未取消旧任务”；提示等待，或仅在用户确认后显式 `replace: true`（若这是新任务还须带 `newTask: true`）；
   - 有活动任务且 `replace === true` 但 `newTask !== true`：因为是新任务路径，必须在取消旧任务前报错要求显式 `newTask: true`；
   - 无冲突、`newTask: true` 可继续时，本步只标记这是一个待创建的根任务，尚未停止任何旧任务。
5. 对没有 `reworkOf`、已通过第 4 步的请求执行历史门槛：
   - 在当前已加载运行记录中，没有任何同仓库历史记录时，可直接创建根任务；
   - 只要同仓库已有任意历史记录（包括 `passed`、失败、取消、重载后标记为 `lost` 的旧记录），且 `newTask !== true`，就拒绝并提示：续轮传 `reworkOf: "<最新叶子 runId>"`；确实是新工作则传 `newTask: true`；
   - `newTask: true` 创建新谱系，`round = 0`、`rootRunId = 自身 id`、`reworkOf = null`、`maxRounds = 当前配置快照`。
6. 按计算出的轮次校验遗留 `round` 参数（见第 3 节）。
7. 检查同一规范化仓库的 `#active()`（覆盖 `reworkOf` 路径可能遇到的其他活动任务）：
   - 有活动任务且 `replace !== true`：按第 4 步同样的同仓库冲突处理；
   - 有活动任务且 `replace === true`：先做并发容量预检，再逐个 `requestStop(old, 'replaced')`，等待旧任务终结；未终结的才 `#forceStop(old, 'replaced')`。保持现有取消语义，不新增回滚。
8. 检查 `maxConcurrentRuns`。如果 `replace: true` 但去掉同仓旧任务后仍没有空位（其他仓库已占满），必须在取消旧任务之前拒绝，避免无意义地打断旧任务。全局槽位已由启动准入串行保护，等待旧任务期间其他仓库不能抢走刚释放的槽位。
9. 在同一个临界区里生成并写入 `this.runs`，让新任务立刻成为活动任务；释放准入后再等待 `#saveNow()` 并启动 `#launch()`。

### 并发保护

在服务内增加一个串行的启动准入队列/互斥（例如 promise 链），只包住 `start()` 的第 3–9 步判定、可选停止等待和 `this.runs.set()`。`codex_status`、`codex_cancel`、正在运行的 Codex 终态处理不进入此队列。

原因是现有 `start()` 中有 `await`：两个并发 `codex_start` 如果同时通过活动检查就会都创建任务；`replace: true` 等待旧任务退出时也可能被另一个启动插入。准入串行后：

- 第一个启动插入新记录后，后一个才会读取 `#active()`，不会同时创建同仓任务；
- `replace` 等待期间其他启动排队；最多受现有 `interruptGraceMs + 2000` 等待影响；
- 队列内抛错必须释放锁，不能让后续启动永久挂起。

### 报错文案（验收时可据此断言关键信息）

- 同仓冲突：包含“同仓库已有活动任务”、活动 `runId`、“未创建新任务，也未取消旧任务”、提示等待或用户确认后传 `replace: true`。
- 历史任务未声明类型：包含“同仓库已有历史任务”、要求续轮传 `reworkOf`、或新任务传 `newTask: true`。
- 父任务不存在 / 跨仓库 / 尚未终结 / 已有子任务 / 已达最大轮次：分别包含对应事实和 `reworkOf` 或冲突 `runId`；超限文案包含 `maxRounds=N` 和“不再返工”。
- 轮次迁移：包含“round 已弃用，由插件计算”、本次计算值，并提示省略 `round`。

校验拒绝不进入 `#finalize()`，因此不会写失败记录、不会调用 `failureGates.arm()`、不会 follow-up 主代理。拒绝 `replace` 前未改动旧任务，因此 `codex_status` 里旧任务状态和进度保持原样。

## 6. 持久化、重载与旧版本兼容

当前 `#persisted()` 写入 `version: 1` 和 `publicSnapshot()`。本次改为版本 `2`，并让 `publicSnapshot()` 包含 `maxRounds` 与谱系字段。`#load()` 对旧记录做内存归一化，不要求用户手工迁移文件：

- `rootRunId = saved.rootRunId || saved.runId`
- `reworkOf = saved.reworkOf ?? null`
- `round = Number.isInteger(saved.round) && saved.round >= 0 ? saved.round : 0`
- `maxRounds = 合法 saved.maxRounds ?? saved.result?.maxRounds ?? 当前 config.review.maxRounds`

旧记录没有父链信息，因此各自作为旧谱系的根保留原 `round` 展示值；它们仍可被 `reworkOf` 引用，下一轮按 `round + 1` 计算并以保存的/默认的上限判断。原来对“从活动变 `lost`”和失败锁的恢复逻辑不变。

完成的任务及其子关系只依赖 `reworkOf` 字段，插件重载后从状态目录重新加载，因此已到上限的链在重启后仍不能再续轮。不要清理或裁剪这些运行记录；本批没有状态淘汰机制。

## 7. 需要同步的提示与文档

以下位置目前要求主代理手动算 `round`，要一并改为 `reworkOf`：

- `lib/index.js` 的 `codex_start` 工具 description / parameters（新增 `reworkOf`、`replace`、`newTask`；`round` 标为弃用兼容参数）。
- `lib/index.js` 的 `nextAction`（协商终态）、`#notificationText()` 的“如需返工请传 round: n”改为“传 `reworkOf: "<本轮 runId>"`”。
- `README.md` 的工具列表、`review.maxRounds` 说明、只读协商与返工段；补充 `newTask` 规则、谱系继承上限、并发替换默认拒绝。当前“轮次由主代理传入，插件不会跨任务自动计数”必须删除。
- `package.json` 版本升为 `0.2.0`；核对 `lib/index.js` 原遗留的指导文本是否还有“请传 round”。
- 部署验收后，由主代理同步 `~/.dsh/AGENTS.md` 中的轮次约定，不再要求主代理传 `round = 上一轮 + 1`。该文件在插件仓库之外，不属于 Codex 本轮可写范围。

不修改 `client.js`、locale、配置 Schema 或 `lib/config.js`；配置项名字和取值范围不变。

## 8. 测试计划

沿用现有 `node:test` + 临时目录 + stub `CodexSession` 的方式，不调用真实模型。新增测试可放入 `test/start-guards.test.js`、`test/round-lineage.test.js`（名称可调整），并更新 `test/review-rounds.test.js` 中依赖调用方传 `round` 的用例。每个拒绝场景都断言：无新 run 记录、无新状态文件、旧任务状态不变、`CodexSession.start` 调用次数未增加。

### 8.1 同仓库保护

| 场景 | 预期 |
| --- | --- |
| 空仓库首次 `codex_start` | 正常创建根任务；不要求 `newTask` |
| 同仓有活动任务，调用 `newTask: true` 但不传 `replace`（或 `replace: false`） | 拒绝；活动旧任务仍 running，未收到 interrupt；没有新任务记录 |
| 同仓有活动任务，`newTask: true, replace: true` | 旧任务走现有 `requestStop('replaced')` 并终结为 cancelled；随后创建新根任务；只新任务为活动 |
| 不同仓库同时各有一个任务 | 均可创建，不互相取消；受现有 `maxConcurrentRuns` 限制 |
| 同仓两个并发 `newTask: true` 且均无 `replace` | 恰好一个成功、一个得到同仓冲突；只有一个活动 |
| 其他仓库占满并发槽，且同仓有活动任务，`replace: true` | 在取消旧任务前因容量不足拒绝；旧任务保持活动 |
| 替换请求在轮次/父任务校验失败时 | 先因为非法返工拒绝，绝不取消当前活动任务 |

### 8.2 强制轮次与谱系

| 场景 | 预期 |
| --- | --- |
| 新仓库首次且不传 `reworkOf/newTask/round` | `round=0`、`reworkOf=null`、`rootRunId=自身`、`maxRounds=当前配置` |
| 同仓已有历史记录，再启动但不传 `newTask` 且无 `reworkOf` | 拒绝，不产生新谱系；提示用 `reworkOf` 或 `newTask: true` |
| 同仓已有历史记录，传 `newTask: true` | 允许创建全新根任务 `round=0`，不改旧谱系 |
| `reworkOf` 指向根任务 | 自动 `round=1`、`rootRunId=根`、`reworkOf=根 id`；结果与持久化都可查询 |
| 连续返工 | 再以第 1 轮为父得到第 2 轮；`rootRunId` 始终不变；父链记录正确 |
| `maxRounds=2`，父任务为第 2 轮 | 允许创建第 2 轮（它自己是最后一轮）；第 2 轮终结后任何引用它的 `reworkOf` 在启动前被拒绝 |
| 同一父任务已有子任务后重复引用父任务 | 拒绝并给出已存在子 `runId`；必须引用最新叶子 |
| `reworkOf` 不存在 / 空字符串 | 拒绝，不启动、不取消任何任务 |
| `reworkOf` 指向不同仓库任务 | 拒绝 |
| `reworkOf` 指向仍活动任务 | 拒绝；即使 `replace: true` 也不取消后复用 |
| 谱系创建后改大/改小配置 `maxRounds` | 后继继承父任务快照；新 `newTask` 根用当前配置 |
| 重载插件后从已完成最新叶子继续 | 谱系、轮次、上限仍正确；到上限仍拒绝 |
| 新旧 v1 状态记录加载 | 保留旧 `round`、补出有效 `maxRounds` 和根字段；旧活动记录仍转 `lost` |
| 遗留输入兼容：`round` 与计算值相同 | 可执行，但值来自插件；状态与持久化中的轮次仍由谱系计算 |
| 遗留输入兼容：`round` 与计算值不符、或没有 `reworkOf` 却传 `round > 0` | 在启动前拒绝，提示改用 `reworkOf` |
| 同时传 `reworkOf` 与 `newTask: true` | 拒绝，提示二选一 |
| 工具 schema 与描述 | 暴露 `reworkOf: string`、`newTask: boolean`、`replace: boolean`；`round` 不再作为轮次说明；描述明确默认拒绝替换和 `reworkOf` 自动计数 |

同时更新原 `review-rounds.test.js`：

- 不再靠给 `codex_start` 传任意 `round` 构造第 2/3 轮，而是通过 `reworkOf` 真实串出链。
- 保持对协商跳过、`finalRound`、`remainingBySeverity`、通过时正常 `passed` 等现有行为的断言。
- 通知和 `nextAction` 应输出 `reworkOf: "<runId>"` 而不是手算 `round: n`；到最后一轮仍不委派。

回归要求：`npm test` 全部通过；现有复核、协商、失败安全闸、配置卡测试不能因本批修改而退化。执行测试的环境需允许 Node 子进程管道（受限沙箱出现 `spawn EPERM` 是环境限制，不是测试通过依据）。

## 9. 建议实施顺序

1. 在 `publicSnapshot()` 和 `#makeRun()` 加入谱系字段、持久化 `maxRounds`；`#load()` 做 v1 归一化。
2. 实现并测试 `start()` 的准入串行、`reworkOf` 校验/计算和 `newTask` 门槛；本阶段先不替换旧 UI/通知文案，先确保拒绝前零副作用。
3. 实现同仓库默认拒绝与 `replace: true` 路径，保留容量预检。
4. 更新 `nextAction`、通知、工具 schema/description，再更新 README 和版本号。
5. 更新现有测试、补齐上表用例；运行 `npm test`、检查 `git diff --check` 和实际 diff 范围。
6. 独立验收通过后提交并推送；再更新 `~/.dsh/AGENTS.md` 的协作约定。

## 10. 完成定义

- 同仓库有活动任务时，没有 `replace: true` 的任何启动都不再取消它；显式替换仍然工作。
- 调用方不再能通过填 `round` 改变轮次；所有轮次来自已持久化谱系，超上限在启动 Codex 前被拒绝。
- 新会话面对历史链时不会悄悄重置为第 0 轮；必须引用最新叶子，或显式 `newTask: true` 另起新任务。
- 重载/重启后计数与上限仍然生效；旧状态可读取。
- 自动化测试和 README/工具文案与实现一致；本批未引入 `codex_negotiate` 或其他范围外改动。

## 11. 边界与剩余风险

- `newTask: true` 是人为的语义声明；插件无法判断两份任务书是否是同一件工作。它的作用是去掉“漏传即静默重置”，不是阻止主代理有意另起任务。用户需求变化导致重启谱系时，主代理应明确说明这是新任务。
- `replace: true` 同样是主代理的显式声明，插件无法验证用户是否真的同意；工具说明必须要求“只有用户明确确认替换后才传”。本批不实现交互式确认流程。
- 单进程状态目录模型不防多个 DSH 实例同时操作同一状态目录；这是既有架构限制，不在本批解决。
