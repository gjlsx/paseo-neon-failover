# `neon-failover` 插件设计初稿（v0.1 Draft）

- **状态**：Draft（待 Grok 只读审核后定稿）
- **仓库布局**：`D:\work\aiwork\paseo-neon-failover\main`（开发 Worktree：`worktrees\failover-mvp`，Scope：`failover-mvp`）
- **运行环境**：Windows + Paseo `>=0.21.1`（`--server-only` 纯后端插件）+ `aswap 0.3.x` + `agy 1.6.x` + Node `>=22`

---

## 1. 目标与边界

### 1.1 目标
解决 `架构师 · Neon`（`antigravity/gemini-4-neon`）在 Paseo 运行期间的两类核心痛点，并提供可扩展的规则机制：
1. **5 小时 / Usage Limit 自动切号原地续跑**：捕获限额错误 → 记冷却 → 通过本机 `aswap` 切至备用账号槽位 → **优先在当前 session 原地 `reload()` + `send(continue)` 继续**（保留当前窗口与上下文）；仅在原地恢复失败时自动降级为同 workspace 新建 `架构师 · Neon` 接力会话。
2. **双号耗尽 & 任意异常中断的 3 声长鸣 + 消息双告警**：
   - 双号均处于 5h 冷却或切号失败时，立即停止循环并触发 **Windows 3 声长鸣 + Paseo 消息通知**。
   - 对非额度类中断（如 `FAILED_PRECONDITION (code 400): User location is not supported for the API use.`）以及**任何未被自动恢复规则处理的异常中断**，默认触发 **3 声长鸣 + Paseo 消息通知**，不盲目切号。
3. **可扩展状态规则引擎**：通过 `~/.paseo/neon-failover-rules.json` 定义有序规则（匹配条件 + 执行动作），后续新错误类型只需增改 JSON 规则，无需改代码。

### 1.2 非目标与红线
- 不修改 Paseo 或 `agy` 源码，不读写/打印/存储 OAuth token、邮箱或 Windows Credential Manager 明文凭据（状态文件仅记录槽位号 `1`/`2` 与时间戳）。
- 不改动现有 Pi Codex（`pi` / `pi-smith` / `pi-codex-active.json`）切换机制。
- 不做前端重 UI（纯 `--server-only`）；**禁止**在无 client renderer 的情况下向 timeline 写入自定义插件条目（否则 UI 会出现 `Plugin timeline item unavailable`）。
- 不做后台定时轮询 Google 额度接口（仅在真实回合异常时响应，降低账号风控面）。

---

## 2. 架构与核心设计

### 2.1 目标角色精准识别（仅响应 `架构师 · Neon`）
Paseo 中 `检查员 · Neon`、`小青 · 贴身管家` 与 `架构师 · Neon` 共用 `antigravity` provider，且新建会话标题可能被自动改为用户首条消息（如 `"hi"`）。因此采用两层识别：
1. **新建会话打标（`agent.create.before`）**：
   - 检查 `config.provider === "antigravity"`：
   - 若 `config.systemPrompt` 匹配配置中的 `includeSystemPromptPatterns`（默认 `["架构师 · Neon"]`）且未命中 `excludeSystemPromptPatterns`（默认 `["检查员 · Neon", "小青"]`），写入 `metadata.neonFailoverRole = "architect"`；
   - 若命中排除模式（`检查员 · Neon`、`小青` 等），写入 `metadata.neonFailoverRole = "excluded"`。
2. **回合结束判定（`agent.turn.after`）**：
   - 先过滤硬条件：`agent.provider === "antigravity"` 且 `!agent.background` 且 `agent.parentAgentId === null`。
   - 若 `agent.metadata.neonFailoverRole === "excluded"` → 直接忽略。
   - 若 `agent.metadata.neonFailoverRole === "architect"` → 直接放行。
   - **兼容插件安装前已存在的老会话**（无 `neonFailoverRole` 元数据）：
     - 若 `agent.title` 命中 `excludeTitlePatterns`（默认 `["检查员", "小青", "小白", "大法师", "程序猿", "观察家"]`）→ 忽略。
     - 调用 `paseo.agents.ref(agent.id).refresh()` 核对 `model === "gemini-4-neon"`（可配置）且 `currentModeId !== "full-access"`（`检查员 · Neon` 为 `full-access`，`架构师 · Neon` 为 `default`）；满足则视为受管架构师会话。

### 2.2 异常文本提取（覆盖 `outcome` 与最新 Turn Timeline）
`agent.turn.after` 提供 `outcome`:
- `{ kind: "completed" }`
- `{ kind: "failed"; error: { message: string; code?: string } }`
- `{ kind: "canceled"; reason: string }`

提取逻辑：
1. 若 `outcome.kind === "completed"`：默认不触发；但为兼容某些 CLI 将 `⚠ FAILED_PRECONDITION ...` 输出为错误条目而非 `failed` outcome 的情况，可选配置 `inspectCompletedTimelineForErrors`（默认 `false`，或仅在确认需要时通过规则开关启用；具体边界请 Grok 评审）。
2. 若 `outcome.kind === "failed"`：拼接 `outcome.error.code` 与 `outcome.error.message`；若文本过短或缺失，再调用 `paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })` 过滤同 `turnId` 的错误条目文本做补充。
3. 若 `outcome.kind === "canceled"`：提取 `outcome.reason`。正常用户主动取消（如 `user_canceled` / `canceled` / `interrupted_by_user`）由内置 `user_canceled_ignore` 规则放行，不误报；异常取消原因（如进程崩溃/断连）落入规则匹配，未命中自动恢复规则时由兜底规则触发 **3 声长鸣 + 消息告警**。

### 2.3 可扩展规则引擎（`~/.paseo/neon-failover-rules.json`）
首次加载若文件不存在，自动按原子写创建默认规则文件；每次 `agent.turn.after` 读取并按 `mtimeMs` 缓存（修改 JSON 立即热生效，无需重启 daemon）。使用 `zod` 校验；若用户改坏 JSON，记录错误日志、回退内置默认规则并触发一次告警提示，绝不崩溃插件。

单条规则结构：
```ts
type RuleAction =
  | "failover_aswap_reload_continue" // 5h限额：切aswap -> 原地reload+Continue -> 失败兜底新会话 -> 双号耗尽告警
  | "alert_user"                     // 3声长鸣 + Paseo消息通知（不切号）
  | "reload_continue"                // 同号原地reload+Continue（受maxRetries限制，超限转alert_user）
  | "ignore";                        // 静默忽略
```
每条规则包含：`id`、`enabled`、`description`、`match`（`outcomeKinds`、`anyPatterns`、`allPatterns`、`caseInsensitive`）、`action`、`cooldownMinutes?`、`maxRetries?`、`continuePrompt?`、`notificationTitle?`、`notificationBody?`、`sound?`（覆写蜂鸣参数）。

内置默认规则顺序（自上而下首条命中）：
1. **`quota_limit_failover`** (`failover_aswap_reload_continue`, `cooldownMinutes: 300`):
   - `outcomeKinds: ["failed"]`
   - `anyPatterns`: `usage limit`, `5-hour`, `5 hour`, `quota exhausted`, `RESOURCE_EXHAUSTED`, `rate limit.*reset`, `limit has been reached`, `hit your limit`, `too many requests.*reset`
2. **`location_not_supported`** (`alert_user`):
   - `outcomeKinds: ["failed", "canceled"]`
   - `anyPatterns`: `User location is not supported`, `FAILED_PRECONDITION`, `location is not supported for the API`
   - 提示检查 VPN/代理节点，**不切号**，立即发 **3 声长鸣 + Paseo 通知**。
3. **`user_canceled_ignore`** (`ignore`):
   - `outcomeKinds: ["canceled"]`
   - `anyPatterns`: `^(user_?cancel(ed|led)?|cancel(ed|led)?|abort(ed)?_by_user|interrupted_by_user)$`
4. **`catch_all_abnormal_interruption`** (`alert_user`，最低优先级兜底，默认开启):
   - `outcomeKinds: ["failed", "canceled"]`
   - `anyPatterns`: `.*`
   - 保证**任何未被自动恢复的异常中断都会触发 3 声长鸣 + Paseo 消息告警**。

### 2.4 切号与原地续跑流程（`failover_aswap_reload_continue`）
状态文件：`~/.paseo/neon-failover-state.json`（原子写 `tmp + rename`），**仅保存槽位号、冷却时间戳、待验证切号记录、重试/去重记录，不存任何凭据或邮箱**。

1. **全局互斥**：进程内串行锁 + 状态文件刷新，保证多工作区并发撞限额时只切换一次。
2. **读取当前槽位与候选槽位**：
   - 调用 `aswap list --json`（超时 15s，不经过 shell 拼接），解析 `activeAccountNumber` 与 `accounts[].number`（若仅有 `<=1` 个槽位直接转双号/单号耗尽告警）。
   - 将当前 `activeAccountNumber` 写入冷却：`limitedAt = now`，`limitedUntil = parsedResetTime || (now + cooldownMinutes * 60_000)`。
   - 在其余槽位中选择第一个 `limitedUntil <= now`（未冷却）的槽位 `targetSlot`。
   - 若所有槽位均在冷却中 → **停止切换（绝不死循环）** → 触发 **`alert_user`**（3 声长鸣 + Paseo 消息通知，列出最早预计恢复时间）。
3. **执行 `aswap switch`**：
   - 执行 `aswap switch <targetSlot> --json`（超时 30s），验证退出码 0，并校验结果中活动槽位为 `targetSlot`（若返回失败，转 `alert_user` 告警）。
4. **主路径：当前 Session 原地切号续跑**：
   - 调用 `paseo.agents.ref(agent.id).reload()`（关闭旧 `agy acp` 进程，用新凭据拉起并挂载同一本地对话历史）。
   - 写入一条 `pendingHandoffVerify[agent.id] = { targetSlot, switchedAt, fallbackAttempted: false }`。
   - 调用 `paseo.agents.ref(agent.id).send(continuePrompt, { activeTurnBehavior: "queue" })`（若旧宿主拒绝 `queue` 参数，捕获后降级为无 options 的 `send(continuePrompt)`）。
   - 默认 `continuePrompt`：简洁说明已切至备用槽位并原地重载，要求先核对当前上下文与工作树状态、严禁重复派工/提交，然后继续未完成步骤。
   - 发送一条轻量 info 日志，不触发 3 声长鸣（因为已自动恢复）。
5. **自动兜底路径（仅当原地恢复失败时触发）**：
   - 触发条件：① `reload()` 或紧接着的 `send()` 抛错；或 ② 切号后极短窗口（如 90s 内）下一次 `agent.turn.after` 立即失败且错误为会话/跨号不兼容（非新的额度耗尽；若新号也报额度耗尽，则标记新槽位冷却 → 双号耗尽告警，绝不误判为 session 失败）。
   - 兜底动作（每个切号周期最多执行 1 次，防止循环）：在同 `workspaceId`（或同 `cwd`）用 `paseo.agents.create(...)` 拉起新 `架构师 · Neon` 会话，传入 `taskexec` 6 步断点续跑简报；归档/保留旧会话（默认不强删旧会话以免丢失人工排查记录，仅发 Paseo 通知直链新会话）。若兜底创建也失败，触发 **3 声长鸣 + 消息告警**。

### 2.5 告警执行器（3 声长鸣 + Paseo 消息通知）
- **声音告警**：Windows 下通过 `execCommand` 调用 `powershell.exe -NoProfile -Command` 执行 3 声长鸣（默认 `count: 3, frequencyHz: 1046, durationMs: 650, gapMs: 260`，可在规则文件中覆盖）。
  - **关键细节**：Paseo 的 `server.notifications.send` 在用户当前正盯着该对话窗口时会返回 `{ status: "suppressed", reason: "focused" }`；即便通知被 `suppressed`，**3 声长鸣仍必须照常播放**（确保用户挂机或视线移开屏幕时一定能听到）。
- **消息通知**：`server.notifications.send({ title, body, key, open: { type: "agent", agentId } })`，完整处理 `sent | suppressed | deduplicated | rate_limited` 四种返回值且不抛异常。
- **告警防刷屏去重**：同一 `(agentId, ruleId)` 在 `alertDedupSeconds`（默认 60s）内不重复轰鸣。

---

## 3. 模块划分与文件清单

保持零运行时外部依赖（仅用 Node 内置模块 + Paseo 宿主提供的 `@getpaseo/plugin` / `zod`）：

| 文件 | 职责 |
|---|---|
| `index.server.ts` | 插件入口：注册 `agent.create.before`、`agent.turn.after` 与 cleanup |
| `server/types.ts` | 规则、状态、适配器接口与 Zod schema 定义 |
| `server/rules.ts` | 默认规则生成、`~/.paseo/neon-failover-rules.json` 热加载与校验、规则匹配、重置时间解析 |
| `server/state.ts` | `~/.paseo/neon-failover-state.json` 原子读写、冷却判断、全局互斥锁、告警去重 |
| `server/aswap.ts` | `aswap list --json` / `aswap switch <n> --json` 封装与 JSON 解析 |
| `server/alert.ts` | Windows 3 声长鸣执行器 + `server.notifications.send` 封装 |
| `server/engine.ts` | 核心状态机：角色过滤、规则路由、原地 `reload+send`、兜底接力、双号耗尽升级 |
| `test/neon-failover.test.ts` | Node 22 原生 `node --test` 全链路单元测试（纯内存/临时目录，mock `aswap`、蜂鸣与 Paseo API，不真切号、不真响） |
| `package.json` / `paseo-plugin.json` / `OVERVIEW.md` | 插件元数据、`test` 脚本与简体中文使用说明（含自定义规则添加示例） |

*(删除脚手架自带示例 `server/greeting.ts`。)*

---

## 4. 阶段规划与验收标准

本项目体量清晰、高内聚，采用 **单阶段（Stage 1）完整交付**：

### 验收标准（可测）
1. **类型与静态检查**：`npm run typecheck` 通过（0 error）。
2. **全链路自动化测试**（`npm test`）：覆盖以下全部场景并 100% 通过：
   - 角色过滤：`架构师 · Neon` 命中；`检查员 · Neon`、`小青 · 贴身管家`、后台 agent、子 agent（`parentAgentId !== null`）全部严格忽略；无元数据的历史老架构师会话正确兼容。
   - 规则引擎：首次自动生成默认规则；热修改/新增自定义规则立即生效；规则 JSON 损坏时安全回退默认规则并告警。
   - 5h 限额切号主路径：模拟槽位 2 撞 5h 限额 → 记录槽位 2 冷却 → 调 `aswap switch 1 --json` → 原地 `reload()` → 原地 `send(continue)`，且不触发 3 声长鸣。
   - 原地 `reload()` 失败兜底：原地 `reload()` 抛错或切号后立即报跨号 session 错误 → 自动在同 workspace 拉起新接力会话，不无限循环。
   - 双号耗尽保护：两槽位均在冷却中（或切换后备用槽也撞限额）→ 停止切换 → 触发 **3 声长鸣 + Paseo 通知**。
   - 地区限制错误（`FAILED_PRECONDITION (code 400): User location is not supported for the API use.`）：命中 `location_not_supported` → **不调用 `aswap`** → 立即触发 **3 声长鸣 + Paseo 通知**。
   - 未知异常中断兜底：任意未预设的 `failed` 错误或异常 `canceled` 原因 → 命中 `catch_all_abnormal_interruption` → 触发 **3 声长鸣 + Paseo 通知**；正常用户手动取消（`user_canceled`）静默忽略。
   - 并发互斥：两个工作区同时撞 5h 限额 → 全局锁串行化，只切一次号，不来回震荡。
   - 安全约束：状态文件与日志中不含邮箱/token/凭据字符串；通知 `suppressed` 时仍播放 3 声长鸣。
3. **本机实测验收（合入 `main` 后）**：
   - `paseo plugin install D:\work\aiwork\paseo-neon-failover\main --id neon-failover` 安装并确认 `paseo plugin ls` 状态为 `running`、日志无报错、自动生成 `~/.paseo/neon-failover-rules.json`。
   - 实测本机 3 声长鸣命令可正常发声；实测 `aswap list --json` 适配解析正常（不无故打断当前在线窗口，或经验证后还原原活跃槽位）。
