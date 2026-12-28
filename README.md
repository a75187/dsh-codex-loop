# dsh-codex-loop

把本机 Codex 的启动、进度、状态和一次独立 DSH GPT 复核收敛为一个 DSH Host 插件。

## 工具

- `codex_start({ repo, task, title?, model?, effort?, reworkOf?, newTask?, replace?, round? })`: starts Codex and returns `runId`. `reworkOf` selects a completed parent run; the plugin computes the next round and inherits `rootRunId` and the parent `maxRounds`. Without `reworkOf`, a repository with any history requires `newTask: true`. Same-repository active runs are rejected by default; replacement requires strict `replace: true`, and a new root replacement also requires `newTask: true`. `round` is a legacy migration assertion only; omit it.
- `codex_status({ runId? })`：无 `runId` 时列出活动与最近任务；有 `runId` 时返回 Codex 事件摘要、最近命令/文件变更、候选变更、复核结论及只读协商结果。
- `codex_cancel({ runId, reason? })`：取消活动任务。Codex 正在执行时发送 `turn/interrupt`，宽限后仍不退出才终止该次 app-server 进程树；复核阶段取消独立的 DSH 复核 Agent；协商阶段终止只读 Codex 进程。

编码任务正常 `turn/completed` 后只自动复核一次。复核由独立、临时创建的 DSH Agent 完成，默认使用当前 DSH 的 `hy/gpt-5.5`；它只能使用四个只读/白名单测试工具 `codex_review_list`、`codex_review_read`、`codex_review_search`、`codex_review_test`。插件不自动返工、提交、推送或回退。

正常完成自动复核、终态为 `passed`、`negotiated`、`changesSuggested` 或 `reviewUncertain` 时，会向发起任务的 DSH 会话追加一条结果通知。失败或中断终态不会自动 follow-up 唤醒主代理；可在其他会话用 `codex_status` 查看同一插件内保留的任务，由用户决定下一步。

## 配置

默认值适合当前安装。需要覆盖时，在 DSH profile 的 `cordis.patch.yml` 中添加 id 为 `dsh-codex-loop` 的覆盖项，例如：

```yaml
- id: dsh-codex-loop
  name: dsh-codex-loop
  config:
    codexExecutable: ""
    stateDir: ""
    maxConcurrentRuns: 4
    notifyOnComplete: true
    failureGate:
      authorizationMarker: "[codex-direct-allow]"
    execution:
      model: gpt-5.6-sol
      maxTaskChars: 200000
      timeoutMs: 1800000
      interruptGraceMs: 5000
    progress:
      maxEvents: 200
      maxMessageChars: 8000
    review:
      provider: hy
      model: gpt-5.5
      reasoningEffort: ""
      timeoutMs: 600000
      maxDiffChars: 100000
      maxResultChars: 30000
      maxRounds: 3
      negotiation:
        enabled: true
        timeoutMs: 900000
        maxFindings: 50
        model: ""
      maxFingerprintFiles: 30000
      maxHashFileBytes: 8388608
      allowedSideEffectPaths: [node_modules, dist, build, target, out, bin, obj, coverage, .next, .pytest_cache, __pycache__, .mypy_cache, .ruff_cache, .cache, .gradle, .turbo]
      testCommands:
        - name: node-tests
          command: node
          args: ["--test", "--test-isolation=none"]
          cwd: "."
          timeoutMs: 120000
```

`reasoningEffort` 留空表示沿用所选路线默认值；当前 `hy/gpt-5.5` 不宣传支持 `high`，传不支持的值会得到 `reviewFailed`。`testCommands` 默认是空数组，插件不会猜构建命令；只有显式配置的命令能以 `shell: false` 方式在候选仓库运行。`allowedSideEffectPaths` 中列出的构建目录不进入源码指纹，因此这些目录内的测试副作用不会作废复核；其他源码变化会令复核作废。

`review.maxRounds` is a positive integer snapshot for each new root lineage. A root has `round=0`; a rework child has `round=parent.round+1` and inherits the parent snapshot. A run with `round == maxRounds` is still created and fully reviewed, but a parent at the cap cannot create another child.

`execution.model` 可在 DSH「设置 → 插件配置」页直接修改，无需编辑 `cordis.patch.yml`；`cordis.patch.yml` 仅作为初始/覆盖值入口。默认是 `gpt-5.6-sol`，每次编码用的模型可由 `codex_start.model` 覆盖。`review.negotiation.model` 留空时使用 `execution.model`，不跟随单次编码的覆盖值；两者都留空时使用 Codex 自己的配置。DSH GPT 复核模型由 `review.provider`、`review.model` 和 `review.reasoningEffort` 单独控制。

State is persisted as JSON under `stateDir` (default `~/.dsh/codex-loop/state`) with version 2 lineage fields. Reloaded active records become `lost` and are not resumed; lineage and max-round snapshots remain enforceable.

## 插件页设置

The plugin settings page can edit `execution.model` and `review.maxRounds`; changing the setting affects new roots only, not existing rework chains.

## 失败安全闸

`codexFailed`、`failed`、`codexInterrupted`、`timedOut`、`lost`、`reviewFailed`、`reviewTimedOut`、`reviewMalformed` 和 `reviewInvalidated` 都是失败终态：

- 不向发起会话发送自动 follow-up；`codex_status` 返回的 `notification.status` 为 `suppressedFailure`。
- 为发起会话（`originSessionId`）加上持久化锁，存于 `stateDir/failure-gates.json`。在锁生效期间，`ctx.tools.guard` 只允许只读检查类工具（如 `read`、`grep`、`glob`、`codex_status`）；写文件、执行命令、派生代理、`codex_start` 和 `codex_cancel` 等副作用工具一律拒绝，未知工具也默认拒绝。
- 用户取消对应的终态是 `cancelled`，不属于失败终态，不加失败锁。
- 只有当前会话收到真实的 DSH 用户消息（`source.kind === "user"` 且有 `rpcId`），且消息包含 `failureGate.authorizationMarker`（默认 `[codex-direct-allow]`），才解除该会话的锁。插件自动追加的通知没有 `rpcId`，不能解锁；普通追问也不能解锁。
- 该锁不能通过配置关闭。`failureGate.authorizationMarker` 只用于覆盖解锁标记，留空回退默认值。插件重载后仍保留锁，且只影响原会话。

## 复核结果

复核结论只能是 `pass`、`needs_changes` 或 `uncertain`。`pass` 和 `uncertain` 分别映射到 `passed`、`reviewUncertain`；`needs_changes` 在未达轮次上限时进入下述协商判定。DSH 复核无法解析、超时、失败、复核前后源码指纹改变分别落到 `reviewMalformed`、`reviewTimedOut`、`reviewFailed`、`reviewInvalidated`；这些都不会当作通过。

| `findings[].severity` | 定义 |
| --- | --- |
| `p0` 阻断 | 功能无法工作、数据损坏或丢失、安全漏洞、崩溃、构建或测试失败；必须立即修复。 |
| `p1` 重要 | 偏离需求、明显 bug、遗漏验收项，或影响正确性、健壮性；应当修复。 |
| `p2` 建议 | 风格、命名、可读性、非阻断的性能优化等；默认不返工。 |

`findings[].severityUncertain` 是布尔值，默认 `false`。复核拿不准严重度时设为 `true`，`severity` 仍填写最可能的等级。Codex 可以判断该问题是否成立，但不能代替用户定级；主代理须先问用户，再决定是否返工。旧复核输出的 `high` 兼容为 `p1`，`medium` 和 `low` 兼容为 `p2`。

### 只读协商与返工

Results expose `round`, `maxRounds`, and `finalRound`. The final round is reviewed normally; only read-only negotiation and further rework are suppressed when the cap is reached.

When `round < maxRounds`, `needs_changes` may run the configured read-only negotiation. Negotiation is advisory and never starts rework automatically.

协商要求用 `json` 代码块返回如下结构（插件也接受裸 JSON）。每个发送的 ref 必须且只能出现在 `agreed` 或 `disagreed` 之一，并带理由；没有条目的类别用空数组。新发现须提供 `p0` / `p1` / `p2`、相对路径、行号和问题描述。

```json
{
  "agreed": [{"ref": "f1", "reason": "问题可复现"}],
  "disagreed": [{"ref": "f2", "reason": "现有校验已覆盖此输入"}],
  "newFindings": [{"severity": "p1", "path": "lib/example.js", "line": 123, "issue": "遗漏边界校验"}]
}
```

- 协商成功为 `negotiated`（已协商，待主代理决定是否返工）。通知和 `codex_status` 提供 `negotiation.agreed`（原 finding）、`negotiation.disagreed`（`{ finding, reason }`）和 `negotiation.newFindings`。主代理只将已认可或新发现、且严重度已确定的 `p0` / `p1`（`result.followUp.reworkCandidates`）作为下一次 `codex_start` 的候选；没有候选就不直接返工。插件不会自动启动返工。
- `disagreed` 须记录并后续告知用户，不返工；不确定项先问用户，`p2` 默认不返工。未被协商覆盖的 `p0` / `p1` 仍可作为参考，但不是 Codex 已认可项。
- 协商关闭、没有符合条件的条目，或协商启动失败、超时、JSON/引用无效时，保留原复核结论并以 `changesSuggested` 返回。协商失败原因会写入 `negotiation.error` 与通知，不触发失败安全闸。

## 测试

在本目录执行：

```powershell
npm test
```
