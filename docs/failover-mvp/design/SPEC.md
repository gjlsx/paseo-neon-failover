# `neon-failover` 插件设计定稿（v1.0 Final）

- **状态**：Final v1.1（已采纳设计审稿 5 项 P1 及 r1 双路验收收敛的规则与并发澄清）
- **仓库布局**：`D:\work\aiwork\paseo-neon-failover\main`（开发 Worktree：`worktrees\failover-mvp`，Scope：`failover-mvp`）
- **关联任务表**：[`taskexec/failover-mvp/tasklist12200125.md`](../../../taskexec/failover-mvp/tasklist12200125.md)（任务行 `t12200125.p001`）
- **运行环境**：Windows + Paseo `>=0.21.1`（`--server-only` 纯后端插件）+ `aswap 0.3.x` + `agy 1.6.x` + Node `>=22`

---

## 1. 目标与边界

### 1.1 目标
解决 `架构师 · Neon`（`antigravity/gemini-4-neon`）在 Paseo 运行期间的异常中断与 5 小时限额切换痛点：
1. **5 小时 / Usage Limit 自动切号 + 当前 Session 原地续跑**：捕获限额错误 → 仅冷却该会话实际启动时的旧槽位 → 通过本机 `aswap` 切至健康备用槽位 → 在**当前 session 原地 `reload()` + `send(continue)`**（保留窗口与上下文）；若原地恢复失败或双号均耗尽，立即升级为 **3 声长鸣 + Paseo 通知**。
2. **所有异常中断均 3 声长鸣 + Paseo 消息通知**：
   - 包括 `⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.`（该类错误在 `agy` 中常以 `outcome.kind === "completed"` + `assistant_message` 行尾 `⚠ ...` 形式出现），不盲目切号，立即发 **3 声长鸣 + Paseo 通知**。
   - 任何未被自动恢复规则处理的异常中断（`failed`、非用户取消的 `canceled`、或 `completed` 回合末尾/整段出现的 `⚠ ...` 异常提示），默认兜底触发 **3 声长鸣 + Paseo 通知**。
3. **可扩展状态规则引擎**：通过 `~/.paseo/neon-failover-rules.json` 配置有序规则，后续新增状态/错误规则只需编辑 JSON 热生效，无需改代码。

### 1.2 非目标与红线
- **零运行时外部依赖**：插件源码不依赖运行时 `zod`（避免 `devDependencies` 未安装导致运行期失败），使用内置 TypeScript 运行时校验函数；仅依赖 Node 内置模块与 Paseo 宿主提供的 `@getpaseo/plugin/server`。
- **零凭据接触与泄露**：不读写 OAuth token 或 Windows Credential Manager，解析 `aswap` 输出后**立即丢弃 `email` 字段**，状态文件与日志只记录槽位号（如 `1`/`2`）与时间戳。
- **不改 Paseo / `agy` 核心源码，不动 Pi Codex 切换机制**。
- **不做前端重 UI，不向 timeline 写入无 renderer 的自定义插件条目**。
- **不在第一版强行 `agents.create` 新建残缺会话**：因 `AgentSnapshotPayload` 不含 `systemPrompt`（老会话无法还原完整角色提示词），原地 `reload()` / `send()` 失败时直接触发 **3 声长鸣 + 通知**（告知备用槽位已切好，请手动开新会话或回复继续），避免拉起缺提示词的半成品会话。

---

## 2. 架构与核心设计

### 2.1 目标角色精准识别（仅响应 `架构师 · Neon`）
1. **新建会话打标（`agent.create.before`）**：
   - 始终**保留并透传 `request.metadata` 已有键**（`{ ...(request.metadata ?? {}), ... }`）。
   - 仅当 `config.provider === "antigravity"` 且 `config.systemPrompt` 为非空字符串时判定角色，且**仅匹配提示词身份开头段（前 240 字符）**，并**严格先判定排除身份再判定纳入身份**（防止「检查员 · Neon」「小青」在开头提及「架构师 · Neon」时被误标为 `architect`）：
     - 先查 `excludeIdentityPatterns`（默认 `["你是「检查员 · Neon」", "你是小青", "你是小白", "你是「大法师", "你是「程序猿", "你是「观察家"]`）→ 命中立即写入 `metadata.neonFailoverRole = "excluded"`；
     - 否则查 `includeIdentityPatterns`（默认 `["你是「架构师 · Neon」"]`）→ 命中写入 `metadata.neonFailoverRole = "architect"`；
     - 若 `config.systemPrompt` 缺失或均未命中，不盲目打标，交由回合期兼容逻辑判断。
2. **会话打开记录启动槽位（`agent.open.before`）**：
   - 忽略 `request.purpose === "history"`（仅历史浏览，不启动活进程）；仅对 `purpose === "interactive"` 且 `provider === "antigravity"` 且 `!background` 的会话，**在进入写锁前**立即以非阻塞/尽力方式（超时 ≤3s）采样当前 `aswap list --json --cached` 活动槽位，再原子写入 `agentLaunchSlots[agentId]`（避免排在并发 `failover` 锁后误采到切换后的新槽位）；不阻塞或拒绝会话打开。
3. **回合结束准入判定（`agent.turn.after`）**：
   - 硬门槛：`agent.provider === "antigravity"` 且 `!agent.background` 且 `agent.parentAgentId === null`。
   - `agent.metadata.neonFailoverRole === "excluded"` → 忽略。
   - `agent.metadata.neonFailoverRole === "architect"` → 放行。
   - **兼容插件安装前已存在的老会话**（无 `neonFailoverRole` 元数据）：
     - 若 `agent.title` 命中 `excludeTitlePatterns`（默认 `["检查员", "小青", "小白", "大法师", "程序猿", "观察家"]`）→ 忽略。
     - 调用 `paseo.agents.ref(agent.id).refresh()` 核对 `snapshot.model === "gemini-4-neon"`（可配置）且 `snapshot.currentModeId !== "full-access"`（`检查员 · Neon` 固化为 `full-access`）；满足则放行。

### 2.2 双通道异常文本提取（关键修复：覆盖 `completed` + `⚠` 通道）
由于 Paseo 内置 `antigravity-provider` 在 `agy` 输出 `⚠ FAILED_PRECONDITION ...` 等提示时仍以 `stopReason=end_turn`（即 `outcome.kind === "completed"`）结束并将 `⚠ ...` 写入 `assistant_message`：

对受管架构师会话，**无论 `outcome.kind` 为 `completed`、`failed` 还是 `canceled`**，统一执行以下提取：
1. **Outcome 通道**：
   - `failed`：取 `[outcome.error.code, outcome.error.message].filter(Boolean).join(": ")`。
   - `canceled`：取 `outcome.reason`。
   - `completed`：初始文本为空。
2. **Timeline `assistant_message` 通道**（`event.turnId !== null` 时）：
   - 调用 `paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })`，严格过滤 `entry.turnId === event.turnId`。
   - 若返回空（`turnId === null` 或已有更新回合），记录精简日志（不视作崩溃，仍继续处理 `outcome` 通道文本）。
   - 遍历该回合全部 `assistant_message` 条目，仅提取**满足以下任一条件**的告警块，避免模型在正常正文中间引用 `⚠` 时误触发：
     - 整条消息去前导空白后以 `⚠` 开头（支持多行错误消息，整段保留）；或
     - 消息末尾存在以 `⚠` 开头的末尾告警块（从末尾最后一段以 `⚠` 起始的行起至消息结尾，覆盖多行续行，但若中间出现正常非错误正文段落则不向上吞并）。
3. **合并判定事件**：
   - `sourceKind`: `"failed" | "canceled" | "completed_warning"`（若 `outcome.kind === "completed"` 且未提取到合法 `⚠` 告警行，则视为正常完成，直接返回，不触发任何规则）。
   - `combinedText`: 合并去重后的错误/告警文本，送入规则引擎匹配。

### 2.3 可扩展规则引擎（`~/.paseo/neon-failover-rules.json`）
- 首次启动/加载若文件不存在，原子写入默认规则文件（UTF-8，格式化缩进便于人工编辑）。
- 每次事件按文件 `mtimeMs` 热检查：文件变更自动重新加载并用轻量 TypeScript 校验器校验（零 `zod` 运行时依赖）。若用户改坏 JSON 或 schema 非法，记录错误日志、安全回退内置默认规则，并发送一次告警通知提示规则文件格式错误（不阻断防护）。
- 支持的动作（`RuleAction`）：
  - `"failover_aswap_reload_continue"`：按 §2.4 执行切号与原地续跑；
  - `"alert_user"`：按 §2.5 发送 3 声长鸣 + Paseo 消息通知（不切号）；
  - `"reload_continue"`：同号原地 `reload()` + `send(continue)`（受 `maxRetries` 限制，未配置时默认上限为 `2`，超限转 `alert_user`；成功后同步刷新该会话 `agentLaunchSlots`）；
  - `"ignore"`：静默忽略。
- 单条规则字段：`id`、`enabled`、`description`、`match: { sourceKinds, anyPatterns, allPatterns?, caseInsensitive? }`、`action`、`cooldownMinutes?`、`maxRetries?`、`continuePrompt?`、`notificationTitle?`、`notificationBody?`、`sound?`（可覆盖 `count`/`frequencyHz`/`durationMs`/`gapMs`）。
- 规则正则编译带安全保护：非法正则记录日志并跳过该条规则（不影响后续规则）。

**内置默认规则（自上而下首条命中）**：
1. **`quota_limit_failover`**（`failover_aswap_reload_continue`, `cooldownMinutes: 300`）：
   - `sourceKinds: ["failed", "completed_warning"]`
   - `anyPatterns`: `usage limit`, `5-hour`, `5 hour`, `quota exhausted`, `RESOURCE_EXHAUSTED`, `limit has been reached`, `hit your limit`, `rate limit.*reset`, `too many requests.*reset`
2. **`location_not_supported`**（`alert_user`）：
   - `sourceKinds: ["failed", "canceled", "completed_warning"]`
   - `anyPatterns`: `User location is not supported`, `FAILED_PRECONDITION`, `location is not supported for the API`
   - 提示检查 VPN / 代理节点，**不切号**，立即发 **3 声长鸣 + Paseo 通知**。
3. **`user_canceled_ignore`**（`ignore`）：
   - `sourceKinds: ["canceled"]`
   - `anyPatterns`: `^(user_?cancel(ed|led)?|cancel(ed|led)?|abort(ed)?_by_user|interrupted_by_user)$`
4. **`catch_all_abnormal_interruption`**（`alert_user`，最低优先级兜底，默认开启）：
   - `sourceKinds: ["failed", "canceled", "completed_warning"]`
   - `anyPatterns`: `.+`
   - 任何未被自动恢复的异常中断均发 **3 声长鸣 + Paseo 通知**。

### 2.4 精准槽位归因与并发安全的切号续跑（`failover_aswap_reload_continue`）
状态文件：`~/.paseo/neon-failover-state.json`（原子写 `tmp + rename`），仅存：
- `lastKnownActiveSlot: number | null`
- `slots: Record<string, { limitedAt: string; limitedUntil: string; reason: string }>`
- `agentLaunchSlots: Record<string, number>`（记录每个受管会话启动/上次成功重载时使用的槽位）
- `pendingSwitchVerify: Record<string, { targetSlot: number; switchedAt: string; fromTurnId: string | null }>`
- `ruleRetries: Record<string, { count: number; lastAt: string }>`
- `recentAlerts: Record<string, string>`（去重时间）

执行步骤（全程在进程内串行互斥锁内执行）：
1. **活动回合防打断校验（三态返回）**：
   - 调用 `paseo.agents.ref(agent.id).refresh()`，明确区分三态：
     - 确认无更新运行回合 → 放行；
     - `snapshot.status === "running"` 且 `snapshot.activeTurn?.turnId && snapshot.activeTurn.turnId !== event.turnId` → 放弃本次 `reload()` 并记日志，不打断用户；
     - `snapshot === null` 或 `refresh()` 抛错 → 无法确认会话状态，**禁止盲目切号/重载**，立即升级触发 **`alert_user`**（3 声长鸣 + 通知；若发生在已切号之后，在通知中注明新槽位已生效但需人工恢复）。
2. **读取本机槽位列表（离线无网络）**：
   - 调用 `aswap list --json --cached`（超时 15s，不走 shell；失败则转 `alert_user`）。
   - 解析 `activeAccountNumber` 与所有可用槽位 `accounts.filter(a => !a.disabled && !a.quarantined)` 的 `number` 及可选 `usage` 中的未来 `resetsAt`；**解析后立即丢弃 `email`**。
3. **优先判断 `pendingSwitchVerify`（防震荡）**：
   - 若 `pendingSwitchVerify[agent.id]` 存在且距今 `<= 90s`：说明本会话刚刚切到 `targetSlot` 并重载后又立刻撞限额。
   - 清除该 `pendingSwitchVerify`，将 `targetSlot` 记入冷却（优先使用 `usage` 中更晚的有效 `resetsAt` 或错误文本解析的重置时间，否则 `now + cooldownMinutes`）。
   - 继续在剩余槽位中寻找未冷却槽位；若已无健康槽位 → 直接转 **双号耗尽 `alert_user`**（3 声长鸣 + 通知，绝不死循环）。
4. **精准归因冷却槽位（解决多工作区并发误冷却）**：
   - 确定当前失败会话实际使用的旧槽位：`failedSlot = state.agentLaunchSlots[agent.id] ?? state.lastKnownActiveSlot ?? activeAccountNumber`。
   - 仅将 `failedSlot` 记入冷却（`limitedAt = now`，`limitedUntil = parsedReset || usageResetsAt || now + cooldownMinutes`）。
   - 若 `activeAccountNumber !== failedSlot` 且 `activeAccountNumber` 未冷却且可用（说明另一工作区刚刚已经帮本机切到了健康备用槽！）：
     - **跳过 `aswap switch`**，直接复用 `targetSlot = activeAccountNumber`，进入第 6 步原地 `reload()` + `send()`！
   - 否则在可用槽位中挑选第一个 `slot !== failedSlot` 且未处于冷却（`limitedUntil <= now`）的 `targetSlot`；若不存在 → **双号耗尽，立即停止并触发 `alert_user`**（3 声长鸣 + 通知，注明各槽位冷却状态与最早恢复时间）。
5. **执行切号（不触发慢速网络校验）**：
   - 调用 `aswap switch <targetSlot> --json --no-verify`（超时 20s；`execCommand` 抛错即视为失败并转 `alert_user`）。
   - 校验返回的活动槽位为 `targetSlot`（若字段缺失，再以 `aswap list --json --cached` 复核 `activeAccountNumber === targetSlot`）。
   - 更新 `state.lastKnownActiveSlot = targetSlot`。
6. **原地 `reload()` + `send(continue)`**：
   - 再次检查未启动新回合后，调用 `await paseo.agents.ref(agent.id).reload()`。
   - 写入 `state.agentLaunchSlots[agent.id] = targetSlot` 与 `state.pendingSwitchVerify[agent.id] = { targetSlot, switchedAt: now, fromTurnId: event.turnId }`，原子落盘状态。
   - 调用 `await paseo.agents.ref(agent.id).send(continuePrompt, { activeTurnBehavior: "queue" })`（若 `reload()` 或 `send()` 抛错，清除 `pendingSwitchVerify` 并立即触发 **`alert_user`**，告知已切至槽位 `targetSlot` 但原地续跑失败，需人工在窗口回复继续）。
   - 若下次同会话正常完成（`outcome.kind === "completed"` 且无 `⚠` 告警），清除 `pendingSwitchVerify[agent.id]` 与该会话 `ruleRetries`。

### 2.5 告警执行器（3 声长鸣 + Paseo 消息通知）
- **3 声长鸣（Windows 默认）**：
  - 默认参数：`count: 3`, `frequencyHz: 1046`, `durationMs: 650`, `gapMs: 260`。
  - 通过 `execCommand("powershell.exe", ["-NoProfile", "-Command", ...], { timeoutMs })` 执行（超时 `>= count * (durationMs + gapMs) + 5000`），避免依赖交互式控制台。
  - **关键保障**：即使 `server.notifications.send` 返回 `suppressed`（用户当前正打开该窗口），**3 声长鸣仍照常播放**。
- **Paseo 消息通知**：
  - 调用 `server.notifications.send({ title, body, key, open: { type: "agent", agentId } })`，安全处理 `sent | suppressed | deduplicated | rate_limited` 全部返回状态，绝不因通知受限抛错。
- **告警去重**：
  - 同一 `(agentId, ruleId)` 在 `alertDedupSeconds`（默认 60s）内不重复响铃（可配置；不同错误规则或不同会话独立计窗）。

---

## 3. 模块划分与工程规范

### 3.1 文件清单（5 个核心服务端模块 + 入口 + 测试）
| 文件 | 职责 |
|---|---|
| `index.server.ts` | 插件入口：注册 `agent.create.before`、`agent.open.before`、`agent.turn.after` 与 cleanup |
| `server/types.ts` | 核心类型定义（规则、状态、适配器接口、依赖注入契约） |
| `server/rules.ts` | 默认规则生成、`~/.paseo/neon-failover-rules.json` 热加载与无依赖校验、规则匹配、重置时间解析、`⚠` 文本提取 |
| `server/state.ts` | `~/.paseo/neon-failover-state.json` 原子读写、槽位冷却计算、全局互斥锁、告警去重 |
| `server/adapters.ts` | `aswap list --json --cached` / `aswap switch <n> --json --no-verify` 封装（丢弃 `email`）+ Windows 3 声长鸣 + Paseo 通知封装 |
| `server/engine.ts` | 核心协调引擎（角色判定、启动槽记录、规则路由、并发安全切号与原地续跑、双号耗尽升级） |
| `test/ts-resolve-hook.mjs` | 仅用于 Node 22 `node --test` 的轻量 `.js -> .ts` ESM 解析钩子（不打包发布） |
| `test/neon-failover.test.ts` | 全链路单元测试（纯临时目录 + mock 适配器，不真切号、不真响） |
| `package.json` / `paseo-plugin.json` / `OVERVIEW.md` | 插件元数据、`test` 脚本、简体中文使用与自定义规则文档 |

*(删除脚手架自带示例 `server/greeting.ts`。)*

### 3.2 导入规范与测试运行方式
- `index.server.ts` 与 `server/*.ts` 统一采用 Paseo 规范的 **`.js` 相对后缀导入**（`import ... from "./server/engine.js"`），同时兼容 Paseo daemon 加载器与 `tsc --noEmit`（`moduleResolution: "Bundler"`）。
- `package.json` 新增 `"test": "node --import ./test/ts-resolve-hook.mjs --test test/*.test.ts"`，使 Node 22 原生 `node --test` 无需构建步骤即可直接运行全套 `.ts` 测试且无解析报错。
- 生产代码零 `zod` 运行时导入；`package.json` `files` 不包含 `test/`。

---

## 4. 验收标准（Stage 1 单阶段交付）

1. **静态检查**：`npm run typecheck` 通过（0 error）。
2. **自动化测试（`npm test`）** 100% 通过，完整覆盖：
   - 角色过滤：`架构师 · Neon`（含提示词正文提及「检查员 · Neon」「小青」的真实提示词）精准标为 `architect` 且保留原 `metadata` 键；`检查员 · Neon`、`小青`、后台/子会话严格排除；无 `metadata` 的历史老架构师会话通过 `refresh()` 正确兼容。
   - 双通道提取：`outcome.kind === "completed"` + `assistant_message` 末尾 `⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.` 精准命中 `location_not_supported` → **不调 `aswap`** → 立即触发 **3 声长鸣 + 通知**；正文中间普通提及 `⚠` 不误触发；`completed` 下 `⚠` 限额文本同样触发切号。
   - 规则引擎：首次自动创建 `~/.paseo/neon-failover-rules.json`；热增改自定义规则立即生效；规则 JSON 损坏回退内置规则并发告警；支持 `reload_continue` + `maxRetries` 达上限转告警。
   - 5h 限额主路径：`aswap list --json --cached` + `aswap switch 1 --json --no-verify` → 原地 `reload()` → `send(continue, { activeTurnBehavior: "queue" })`；不触发 3 声长鸣。
   - 多工作区并发归因：A、B 同在槽位 2，A 先切槽 1 后 B 进入钩子 → B 仅冷却自己的启动槽位 2，识别活动槽 1 健康，**跳过重复 `aswap switch`**，直接原地 `reload()` + `send()`，不误冷却槽 1。
   - `activeTurn` 保护：切号前检测到新回合已启动 → 放弃 `reload()`，不打断用户。
   - 90s 内二次撞限额 & 双号耗尽：切至备用槽后立即再撞限额（或两槽均冷却）→ 冷却两槽、停止切换 → 触发 **3 声长鸣 + Paseo 通知**；`reload()`/`send()` 失败同样转 3 声长鸣 + 通知。
   - 任意未知异常中断兜底：未匹配预设规则的 `failed` / 异常 `canceled` / 末尾 `⚠` → 触发 **3 声长鸣 + 通知**；正常 `user_canceled` 静默忽略。
   - 安全与隐私：状态文件与日志输出严格不含任何 `email` / token 字段；通知 `suppressed` 时仍播放 3 声长鸣。
3. **本机实测验收（合入 `main` 后）**：
   - `paseo plugin install D:\work\aiwork\paseo-neon-failover\main --id neon-failover` 成功且 `paseo plugin ls` 为 `running`，日志无报错。
   - 验证本机 `aswap list --json --cached` 与 `powershell.exe` 隐藏窗口 3 声长鸣通路正常（不打断在线会话），确认 `~/.paseo/neon-failover-rules.json` 可自动生成并可读。
