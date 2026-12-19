# 设计初稿只读审稿原文（`观察家 · Grok`）

- **独立会话**：`01a28f4a-26ea-7ac2-bd54-03a8c6997c91`
- **审核 SHA**：`b64b3c6512774f960fc74f8c89a5a2037360268e`（`docs/failover-mvp/design/SPEC.md` v0.1 Draft）
- **结论**：`REQUEST CHANGES`（全部 5 项 P1 及关键 P2 已在 `SPEC.md` v1.0 Final 完整采纳并修订）

---

## P1（定稿前要改）

1. **`FAILED_PRECONDITION` 会以 `completed` 结束，正文在 `assistant_message` 里。**  
   已安装的 `D:\Tools\Paseo\resources\builtin-plugins\antigravity-provider\server\provider.ts` 写明：agy 把 `⚠ …` 打进助手正文，`stopReason` 仍是 `end_turn`。`turnEnd` 只把整段或行尾匹配 `agent executor error` / `failed to construct executor` 的文本改判为 `failed`。`⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.` 不在这个正则里。ACP 层把它收成 `assistant_message`，不是 `type: "error"`。  
   定稿改为：对受管架构师，无论 `outcome.kind`，都扫描该 `turnId` 的 `assistant_message`，只认「整段就是 `⚠ …`」或「行尾 `\n⚠ …`」；`refetch` 返回空时记日志。

2. **两槽位并发时，冷却对象会变成「现在的活动槽」，备用号会被当成刚耗尽。**  
   冷却键必须是「这个会话上次成功启动时的槽位」（切号成功并 `reload` 之后才更新），不能是钩子执行时的活动槽。`pendingHandoffVerify` 要在冷却和再次 `switch` 之前判断。切号前若 `activeTurn.turnId` 已不是这次失败的回合，放弃这次 `reload`。

3. **`aswap list --json` 和 `aswap switch n --json` 的默认行为会打 Google，并可能隔离备用号。**  
   定稿改为 `aswap list --json --cached` 与 `aswap switch <n> --json --no-verify`。退出码以 `execCommand` 抛错为准，跳过 `disabled` / `quarantined`，解析后丢掉 `email`，日志只留槽位号。

4. **兜底 `paseo.agents.create()` 拿不到原 `systemPrompt`，必填字段也写错了形状；`create.before` 子串排除会误伤架构师。**  
   `agent.create.before` 保留原有 `metadata` 键，排除规则仅匹配角色身份行而非整段提示词。第一版简化为原地 `reload()+send()` 失败直接告警，不拉起缺少 `systemPrompt` 的残缺新会话。

5. **插件加载和 `node --test` 不能共用同一种相对导入。**  
   插件源码使用 `.js` 后缀（兼容 Paseo 加载器与 `tsc --noEmit`）；测试脚本单独挂载 Node 22 `.js -> .ts` 解析钩子。

## P2（关键补充）

- 本机已通过 `execFile("powershell.exe", ...)` + `windowsHide: true` 验证 `[console]::Beep(...)` 可正常发声，超时需大于 `3 * (durationMs + gapMs)`。
- `aswap list --cached` 的 `usage` 若含有效 `resetsAt` 优先采用，否则退回 300 分钟。
- `zod` 位于 `devDependencies`，生产代码去除运行时 `zod` 依赖更安全。

by Grok 4.7 · grok-4.7
