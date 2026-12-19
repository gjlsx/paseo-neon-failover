`neon-failover` 只照看 `架构师 · Neon`（Antigravity，`gemini-4-neon`）。它在 Paseo 里做两件事：5 小时或用量限额时，用本机 `aswap` 换到健康备用槽，并在当前会话原地继续；其他异常中断则三声长鸣，同时发一条 Paseo 通知。

限额路径会冷却这个会话启动时使用的槽位，执行 `aswap switch <槽位> --json --no-verify`，然后 `reload()` 并排队一条防重复的续跑提示：先核对上下文和工作树，不要重复派工或重复提交。规则里的 `continuePrompt` 可以覆盖这句话，`{{slot}}` 会换成目标槽位号。另一个工作区如果已经切到健康槽，这里不会再切一次。两个槽都在冷却、或者原地续跑失败时，停止切换并三声长鸣。地区不支持（`User location is not supported` / `FAILED_PRECONDITION`，含多行续行）只告警，不切号。用户主动取消不响铃。

插件不读取 OAuth token。`aswap` 输出里的邮箱会立刻丢掉。状态文件 `~/.paseo/neon-failover-state.json` 只记录槽位号和时间。

插件启动时就会把规则写到 `~/.paseo/neon-failover-rules.json`。保存后按文件修改时间热加载，不用改代码，也不用重启。规则按顺序第一条命中。自定义规则要放在最后的 `catch_all_abnormal_interruption` 之前，否则会被兜底规则先吃掉。规则文件损坏时，临时改用内置规则并告警一次。

内置规则：

- `quota_limit_failover`：限额，切号并原地续跑，默认冷却 300 分钟。
- `location_not_supported`：地区限制，只告警。
- `user_canceled_ignore`：用户取消，忽略。
- `catch_all_abnormal_interruption`：其余异常中断，告警。

动作可以是 `failover_aswap_reload_continue`、`alert_user`、`reload_continue`（`maxRetries` 默认 2，写 0 则直接告警，超过后改为告警）或 `ignore`。

在兜底规则前增加一条只告警、不切号的规则：

```json
{
  "id": "disk_full_alert",
  "enabled": true,
  "description": "磁盘满时只告警，不切换账号。",
  "match": {
    "sourceKinds": ["failed", "completed_warning"],
    "anyPatterns": ["ENOSPC", "no space left"],
    "caseInsensitive": true
  },
  "action": "alert_user",
  "notificationTitle": "磁盘空间不足",
  "notificationBody": "架构师会话因为磁盘已满中断。请清理磁盘后，在当前窗口回复继续。"
}
```

需要本机 PATH 上有 `aswap`，系统为 Windows，Paseo `>=0.21.1`。三声长鸣由隐藏的 `powershell.exe` 播放。通知即使因为窗口正被打开而显示为 `suppressed`，声音仍会播放。同一会话、同一条规则默认 60 秒内不重复响铃。

它只把开头写着「你是「架构师 · Neon」」的会话当成架构师。检查员、小青、小白、大法师、程序猿、观察家即使后文提到架构师，也不会切号。后台会话和子会话同样跳过。历史浏览不会改写启动槽位。原地续跑失败时不会另开一个缺少角色提示词的新会话。
