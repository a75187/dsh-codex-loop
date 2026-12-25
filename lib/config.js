import Schema from '@deepseek-ai/schemastery'

const testCommand = Schema.object({
  name: Schema.string().default('test'),
  command: Schema.string().default(''),
  args: Schema.array(Schema.string()).default([]),
  cwd: Schema.string().default('.'),
  timeoutMs: Schema.number().default(120000),
})

export const Config = Schema.object({
  codexExecutable: Schema.string().default('').description('Codex CLI executable; empty auto-detects the npm-installed @openai/codex binary.'),
  stateDir: Schema.string().default('').description('Plugin state directory; empty uses ~/.dsh/codex-loop/state. Never placed in the reviewed repository automatically.'),
  maxConcurrentRuns: Schema.number().default(4).description('Maximum active Codex/review runs. A new task in the same repository replaces the old task.'),
  notifyOnComplete: Schema.boolean().default(true).description('Send a follow-up message to the initiating DSH agent for a successful review result. Failed/interrupted outcomes never wake that agent automatically.'),
  failureGate: Schema.object({
    authorizationMarker: Schema.string().default('[codex-direct-allow]').description('Exact marker that a genuine DSH user message must contain to unlock side-effect tools after a failed Codex run or failed review. Blank falls back to the default.'),
  }).description('Mandatory failure safety gate. It cannot be disabled; failed outcomes never auto-wake the initiating agent and block side-effect tools until the user explicitly authorizes direct implementation.'),
  execution: Schema.object({
    model: Schema.string().default('gpt-5.6-sol').description('Codex model used for coding tasks when codex_start does not pass model; empty follows the existing CODEX_HOME/config.toml default.').volatile(),
    maxTaskChars: Schema.number().default(200000).description('Maximum task prompt size sent to Codex.'),
    timeoutMs: Schema.number().default(1800000).description('Wall-clock budget for one Codex turn; on expiry the turn is interrupted.'),
    interruptGraceMs: Schema.number().default(5000).description('Wait after turn/interrupt before force-stopping the app-server process tree.'),
  }).description('Codex execution limits.'),
  progress: Schema.object({
    maxEvents: Schema.number().default(200).description('Number of recent normalized Codex events retained in memory and in status.'),
    maxMessageChars: Schema.number().default(8000).description('Maximum chars retained for one agent message/progress preview.'),
  }).description('Bounded, notification-derived progress retention.'),
  review: Schema.object({
    provider: Schema.string().default('hy').description('DSH model provider used for the independent reviewer (the current DSH GPT route).'),
    model: Schema.string().default('gpt-5.5').description('DSH GPT model used for review; configurable to the provider/model selected for this DSH installation.'),
    reasoningEffort: Schema.string().default('').description('Optional DSH review reasoning effort; empty uses the route default.'),
    timeoutMs: Schema.number().default(600000).description('Review Agent budget; cancellation stops the DSH reviewer, not as a rollback.'),
    maxDiffChars: Schema.number().default(100000).description('Diff excerpt included in the reviewer prompt; changed files remain readable through reviewer tools.'),
    maxResultChars: Schema.number().default(30000).description('Maximum raw reviewer text retained in the persisted result.'),
    maxRounds: Schema.number().default(3).description('复核打回后允许的最大返工轮次；第一轮实施不计入。达到该轮次后不再自动协商返工，主代理只向用户报告结论与未修复的 p0/p1/p2，不再委派 Codex。').volatile(),
    negotiation: Schema.object({
      enabled: Schema.boolean().default(true),
      timeoutMs: Schema.number().default(900000),
      maxFindings: Schema.number().default(50),
      model: Schema.string().default(''),
    }).description('One read-only Codex negotiation for p0/p1 review findings; empty model follows execution.model.'),
    maxFingerprintFiles: Schema.number().default(30000).description('Maximum non-artifact files fingerprinted. Overflow is reported as a limitation.'),
    maxHashFileBytes: Schema.number().default(8388608).description('Files larger than this use size+mtime metadata in the fingerprint instead of a full content hash.'),
    allowedSideEffectPaths: Schema.array(Schema.string()).default([
      'node_modules', 'dist', 'build', 'target', 'out', 'bin', 'obj', 'coverage',
      '.next', '.pytest_cache', '__pycache__', '.mypy_cache', '.ruff_cache', '.cache', '.gradle', '.turbo',
    ]).description('Repository-relative generated/build directories whose writes during review are allowed side effects. Matching basename segments or explicit path prefixes are never treated as Codex code changes.'),
    testCommands: Schema.array(testCommand).default([]).description('Allowlisted test commands exposed to the reviewer. Each is spawned without a shell; empty means no test execution tool is available.'),
  }).description('Independent DSH GPT review policy.'),
})

export const DEFAULT_CONFIG_HINT = {
  provider: 'hy',
  model: 'gpt-5.5',
}
