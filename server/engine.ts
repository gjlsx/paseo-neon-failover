import { AswapError, listSlots, playAlertSound, switchSlot } from "./adapters.js";
import {
  classifyIdentity,
  combineTexts,
  createRulesLoader,
  extractWarningBlocks,
  matchRule,
  outcomeText,
  DEFAULT_RELOAD_CONTINUE_PROMPT,
  parseResetTime,
  redactSecrets,
  renderContinuePrompt,
  type CompiledRule,
  type LoadedRules,
} from "./rules.js";
import { createMutex, readState, writeState } from "./state.js";
import type {
  AccountSnapshot,
  AgentClient,
  AgentSnapshotView,
  Clock,
  CommandRunner,
  CreateRoleInput,
  FailoverState,
  JsonValue,
  Logger,
  Notifier,
  OpenSlotInput,
  SlotList,
  SourceKind,
  TimelineRefetchOptions,
  TurnInput,
} from "./types.js";

const LIST_TIMEOUT_MS = 15_000;
const SWITCH_TIMEOUT_MS = 20_000;
const PENDING_WINDOW_MS = 90_000;
const DEFAULT_LAUNCH_TIMEOUT_MS = 3_000;
const DEFAULT_COOLDOWN_MINUTES = 300;
const DEFAULT_MAX_RETRIES = 2;
const TAIL_TURN: TimelineRefetchOptions = { direction: "tail", limit: 1, wholeTurns: true };

export interface EngineDeps {
  rulesPath: string;
  statePath: string;
  command: CommandRunner;
  notify: Notifier;
  logger: Logger;
  clock: Clock;
  launchSlotTimeoutMs?: number;
}

export interface FailoverEngine {
  init(): Promise<void>;
  assignRole(input: CreateRoleInput): Promise<Record<string, JsonValue> | undefined>;
  rememberLaunchSlot(input: OpenSlotInput): Promise<void>;
  handleTurn(input: TurnInput, agents: AgentClient): Promise<void>;
  dispose(): void;
}

function iso(nowMs: number): string {
  return new Date(nowMs).toISOString();
}

function cooled(state: FailoverState, slot: number, nowMs: number): boolean {
  const entry = state.slots[String(slot)];
  if (!entry) return false;
  const until = Date.parse(entry.limitedUntil);
  return Number.isFinite(until) && until > nowMs;
}

function accountFor(list: SlotList, slot: number): AccountSnapshot | undefined {
  return list.accounts.find((account) => account.number === slot);
}

function available(list: SlotList, slot: number): boolean {
  const account = accountFor(list, slot);
  return !!account && !account.disabled && !account.quarantined;
}

function chooseLimitedUntil(nowMs: number, cooldownMinutes: number, parsed: string | null, usage: string | null): string {
  const parsedMs = parsed ? Date.parse(parsed) : Number.NaN;
  const usageMs = usage ? Date.parse(usage) : Number.NaN;
  if (Number.isFinite(parsedMs) && parsedMs > nowMs) return new Date(parsedMs).toISOString();
  if (Number.isFinite(usageMs) && usageMs > nowMs) return new Date(usageMs).toISOString();
  return new Date(nowMs + cooldownMinutes * 60_000).toISOString();
}

function cooldownSummary(state: FailoverState, nowMs: number): string {
  const rows = Object.entries(state.slots)
    .map(([slot, entry]) => ({ slot, until: Date.parse(entry.limitedUntil) }))
    .filter((row) => Number.isFinite(row.until) && row.until > nowMs)
    .sort((left, right) => left.until - right.until);
  if (rows.length === 0) return "没有可用的健康槽位。";
  const lines = rows.map((row) => `槽位 ${row.slot} 冷却至 ${new Date(row.until).toISOString()}`);
  const earliest = new Date(rows[0]?.until ?? nowMs).toISOString();
  return `${lines.join("；")}。最早恢复时间 ${earliest}。`;
}

function newerTurn(snapshot: AgentSnapshotView | null, turnId: string | null): boolean {
  return snapshot?.status === "running"
    && !!snapshot.activeTurn?.turnId
    && snapshot.activeTurn.turnId !== turnId;
}

type GuardResult = "ok" | "newer_turn" | "refresh_failed";

/**
 * Route one architect turn: admit the session, extract outcome plus trailing warning
 * text, then either ignore, alert, reload, or switch slots and continue in place.
 * Validation: npm test covers the nine SPEC scenarios with a temp directory and mocks.
 */
export function createFailoverEngine(deps: EngineDeps): FailoverEngine {
  const logger: Logger = {
    info(message: string) {
      deps.logger.info(redactSecrets(message));
    },
    error(message: string) {
      deps.logger.error(redactSecrets(message));
    },
  };
  const rules = createRulesLoader(deps.rulesPath, logger);
  const mutex = createMutex();
  const launchSlotTimeoutMs = deps.launchSlotTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
  let stopped = false;
  let alertedRulesMtime: number | null = null;
  let bindSerial = 0;
  let activeBindSerial = 0;
  const agentBindSerial = new Map<string, number>();

  async function loadState(): Promise<FailoverState> {
    return readState(deps.statePath, logger);
  }

  async function saveState(state: FailoverState): Promise<void> {
    await writeState(deps.statePath, state);
  }

  async function alert(state: FailoverState, input: {
    agentId: string;
    ruleId: string;
    title: string;
    body: string;
    sound?: CompiledRule["sound"];
    dedupSeconds: number;
  }): Promise<void> {
    const key = `${input.agentId}:${input.ruleId}`;
    const nowMs = deps.clock.now();
    const previous = state.recentAlerts[key];
    if (previous) {
      const stamp = Date.parse(previous);
      if (Number.isFinite(stamp) && nowMs - stamp < input.dedupSeconds * 1000) {
        logger.info(`skip duplicate alert ${input.ruleId} for ${input.agentId}`);
        return;
      }
    }
    state.recentAlerts[key] = iso(nowMs);
    await saveState(state);
    try {
      await deps.notify.send({
        title: input.title,
        body: redactSecrets(input.body).slice(0, 500),
        key: input.ruleId,
        agentId: input.agentId,
      });
    } catch {
      logger.error("notification failed");
    }
    try {
      await playAlertSound(deps.command, input.sound);
    } catch {
      logger.error("alert sound failed");
    }
  }

  async function alertRulesFile(state: FailoverState, loaded: LoadedRules, agentId: string): Promise<void> {
    if (!loaded.fallback || alertedRulesMtime === loaded.mtimeMs) return;
    alertedRulesMtime = loaded.mtimeMs;
    await alert(state, {
      agentId,
      ruleId: "rules_file_invalid",
      title: "故障转移规则文件无效",
      body: "neon-failover-rules.json 无法解析，已临时改用内置规则。请修正 JSON 后保存。",
      dedupSeconds: loaded.doc.alertDedupSeconds,
    });
  }

  function cool(state: FailoverState, slot: number, until: string, nowMs: number, reason: string): void {
    state.slots[String(slot)] = { limitedAt: iso(nowMs), limitedUntil: until, reason };
  }

  function nextSerial(): number {
    bindSerial += 1;
    return bindSerial;
  }

  function markActiveSlot(): void {
    activeBindSerial = nextSerial();
  }

  function markAgentSlot(agentId: string): void {
    agentBindSerial.set(agentId, nextSerial());
  }

  async function guardTurn(agents: AgentClient, agentId: string, turnId: string | null): Promise<GuardResult> {
    try {
      const snapshot = await agents.refresh(agentId);
      if (snapshot === null) {
        logger.error(`refresh failed for ${agentId}`);
        return "refresh_failed";
      }
      if (newerTurn(snapshot, turnId)) {
        logger.info(`skip reload for ${agentId}: a newer turn is active`);
        return "newer_turn";
      }
      return "ok";
    } catch {
      logger.error(`refresh failed for ${agentId}`);
      return "refresh_failed";
    }
  }

  async function alertUnconfirmed(input: {
    state: FailoverState;
    agentId: string;
    rule: CompiledRule;
    dedupSeconds: number;
    target: number | null;
  }): Promise<void> {
    const body = input.target === null
      ? "无法确认会话状态，已停止自动切号和重载。请在当前窗口查看后手动继续。"
      : `已切换到槽位 ${input.target}，但无法确认会话状态。请在当前窗口手动回复继续。`;
    await alert(input.state, {
      agentId: input.agentId,
      ruleId: input.rule.id,
      title: input.rule.notificationTitle ?? "无法确认会话状态",
      body,
      sound: input.rule.sound,
      dedupSeconds: input.dedupSeconds,
    });
  }

  async function failover(input: {
    agents: AgentClient;
    agentId: string;
    turnId: string | null;
    rule: CompiledRule;
    text: string;
    state: FailoverState;
    dedupSeconds: number;
  }): Promise<void> {
    const { agents, agentId, turnId, rule, text, state, dedupSeconds } = input;
    const before = await guardTurn(agents, agentId, turnId);
    if (before === "newer_turn") return;
    if (before === "refresh_failed") {
      await alertUnconfirmed({ state, agentId, rule, dedupSeconds, target: null });
      return;
    }
    const nowMs = deps.clock.now();
    let slots: SlotList;
    try {
      slots = await listSlots(deps.command, LIST_TIMEOUT_MS, nowMs);
    } catch (error) {
      if (!(error instanceof AswapError)) logger.error("aswap list failed");
      else logger.error(error.message);
      await alert(state, {
        agentId,
        ruleId: rule.id,
        title: rule.notificationTitle ?? "切号失败",
        body: "无法读取本机 aswap 槽位，已停止自动切换。",
        sound: rule.sound,
        dedupSeconds,
      });
      return;
    }
    const parsed = parseResetTime(text, nowMs);
    const cooldownMinutes = rule.cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES;
    const pending = state.pendingSwitchVerify[agentId];
    if (pending) {
      const age = nowMs - Date.parse(pending.switchedAt);
      delete state.pendingSwitchVerify[agentId];
      if (Number.isFinite(age) && age <= PENDING_WINDOW_MS) {
        const usage = accountFor(slots, pending.targetSlot)?.usageResetsAt ?? null;
        cool(state, pending.targetSlot, chooseLimitedUntil(nowMs, cooldownMinutes, parsed, usage), nowMs, rule.id);
        logger.info(`pending switch to slot ${pending.targetSlot} failed again for ${agentId}`);
      }
    }
    const failedSlot = state.agentLaunchSlots[agentId] ?? state.lastKnownActiveSlot ?? slots.activeAccountNumber;
    if (failedSlot === null) {
      await alert(state, {
        agentId,
        ruleId: rule.id,
        title: rule.notificationTitle ?? "切号失败",
        body: "无法确定当前会话使用的槽位，已停止自动切换。",
        sound: rule.sound,
        dedupSeconds,
      });
      return;
    }
    const failedUsage = accountFor(slots, failedSlot)?.usageResetsAt ?? null;
    cool(state, failedSlot, chooseLimitedUntil(nowMs, cooldownMinutes, parsed, failedUsage), nowMs, rule.id);
    await saveState(state);

    const active = slots.activeAccountNumber;
    let target: number | null = null;
    let switched = false;
    if (active !== null && active !== failedSlot && available(slots, active) && !cooled(state, active, nowMs)) {
      target = active;
      logger.info(`reuse active slot ${target} for ${agentId} without aswap switch`);
    } else {
      const candidate = slots.accounts.find((account) => (
        !account.disabled
        && !account.quarantined
        && account.number !== failedSlot
        && !cooled(state, account.number, nowMs)
      ));
      if (!candidate) {
        await alert(state, {
          agentId,
          ruleId: rule.id,
          title: rule.notificationTitle ?? "备用账号均在冷却",
          body: `双号均不可用。${cooldownSummary(state, nowMs)}`,
          sound: rule.sound,
          dedupSeconds,
        });
        return;
      }
      target = candidate.number;
      try {
        let confirmed = await switchSlot(deps.command, target, SWITCH_TIMEOUT_MS);
        if (confirmed === null) {
          const again = await listSlots(deps.command, LIST_TIMEOUT_MS, deps.clock.now());
          confirmed = again.activeAccountNumber;
        }
        if (confirmed !== target) throw new AswapError("aswap switch did not reach the target slot");
      } catch (error) {
        logger.error(error instanceof AswapError ? error.message : "aswap switch failed");
        await alert(state, {
          agentId,
          ruleId: rule.id,
          title: rule.notificationTitle ?? "切号失败",
          body: `切换到槽位 ${target} 失败，已停止自动切换。`,
          sound: rule.sound,
          dedupSeconds,
        });
        return;
      }
      switched = true;
    }
    state.lastKnownActiveSlot = target;
    markActiveSlot();
    await saveState(state);
    const after = await guardTurn(agents, agentId, turnId);
    if (after === "newer_turn") return;
    if (after === "refresh_failed") {
      await alertUnconfirmed({ state, agentId, rule, dedupSeconds, target });
      return;
    }
    try {
      await agents.reload(agentId);
    } catch {
      logger.error(`reload failed for ${agentId} on slot ${target}`);
      delete state.pendingSwitchVerify[agentId];
      await saveState(state);
      await alert(state, {
        agentId,
        ruleId: rule.id,
        title: rule.notificationTitle ?? "原地续跑失败",
        body: `已切换到槽位 ${target}，但原地续跑失败。请在当前窗口手动回复继续。`,
        sound: rule.sound,
        dedupSeconds,
      });
      return;
    }
    state.agentLaunchSlots[agentId] = target;
    markAgentSlot(agentId);
    state.pendingSwitchVerify[agentId] = { targetSlot: target, switchedAt: iso(deps.clock.now()), fromTurnId: turnId };
    await saveState(state);
    try {
      await agents.send(agentId, renderContinuePrompt(rule.continuePrompt, target), { activeTurnBehavior: "queue" });
    } catch {
      logger.error(`send failed for ${agentId} on slot ${target}`);
      delete state.pendingSwitchVerify[agentId];
      await saveState(state);
      await alert(state, {
        agentId,
        ruleId: rule.id,
        title: rule.notificationTitle ?? "原地续跑失败",
        body: `已切换到槽位 ${target}，但原地续跑失败。请在当前窗口手动回复继续。`,
        sound: rule.sound,
        dedupSeconds,
      });
    }
    if (switched) logger.info(`switched ${agentId} to slot ${target}`);
  }

  async function reloadContinue(input: {
    agents: AgentClient;
    agentId: string;
    turnId: string | null;
    rule: CompiledRule;
    text: string;
    state: FailoverState;
    dedupSeconds: number;
  }): Promise<void> {
    const { agents, agentId, rule, text, state, dedupSeconds } = input;
    const retryKey = `${agentId}:${rule.id}`;
    const used = state.ruleRetries[retryKey]?.count ?? 0;
    const retryLimit = rule.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (used >= retryLimit) {
      await alert(state, {
        agentId,
        ruleId: rule.id,
        title: rule.notificationTitle ?? "原地重试已用尽",
        body: `${rule.notificationBody ?? "原地重试达到上限。"}\n${redactSecrets(text).slice(0, 240)}`,
        sound: rule.sound,
        dedupSeconds,
      });
      return;
    }
    const guard = await guardTurn(agents, agentId, input.turnId);
    if (guard === "newer_turn") return;
    if (guard === "refresh_failed") {
      await alertUnconfirmed({ state, agentId, rule, dedupSeconds, target: null });
      return;
    }
    state.ruleRetries[retryKey] = { count: used + 1, lastAt: iso(deps.clock.now()) };
    await saveState(state);
    try {
      await agents.reload(agentId);
      try {
        const slots = await listSlots(deps.command, launchSlotTimeoutMs, deps.clock.now());
        if (slots.activeAccountNumber !== null) {
          state.agentLaunchSlots[agentId] = slots.activeAccountNumber;
          state.lastKnownActiveSlot = slots.activeAccountNumber;
          markAgentSlot(agentId);
          markActiveSlot();
          await saveState(state);
        }
      } catch {
        logger.error("aswap list failed while refreshing launch slot");
      }
      const slot = state.agentLaunchSlots[agentId] ?? state.lastKnownActiveSlot;
      await agents.send(
        agentId,
        renderContinuePrompt(rule.continuePrompt, slot, DEFAULT_RELOAD_CONTINUE_PROMPT),
        { activeTurnBehavior: "queue" },
      );
    } catch {
      logger.error(`reload_continue failed for ${agentId}`);
      await alert(state, {
        agentId,
        ruleId: rule.id,
        title: rule.notificationTitle ?? "原地续跑失败",
        body: `${rule.notificationBody ?? "原地续跑失败。请在当前窗口手动回复继续。"}\n${redactSecrets(text).slice(0, 240)}`,
        sound: rule.sound,
        dedupSeconds,
      });
    }
  }

  async function dispatch(input: {
    agents: AgentClient;
    turn: TurnInput;
    sourceKind: SourceKind;
    text: string;
    loaded: LoadedRules;
    state: FailoverState;
  }): Promise<void> {
    const rule = matchRule(input.loaded.compiled, input.sourceKind, input.text);
    if (!rule || rule.action === "ignore") return;
    const agentId = input.turn.agent.id;
    if (rule.action === "alert_user") {
      const snippet = redactSecrets(input.text).slice(0, 240);
      await alert(input.state, {
        agentId,
        ruleId: rule.id,
        title: rule.notificationTitle ?? "架构师会话需要处理",
        body: [rule.notificationBody ?? "", snippet].filter(Boolean).join("\n"),
        sound: rule.sound,
        dedupSeconds: input.loaded.doc.alertDedupSeconds,
      });
      return;
    }
    if (rule.action === "reload_continue") {
      await reloadContinue({
        agents: input.agents,
        agentId,
        turnId: input.turn.turnId,
        rule,
        text: input.text,
        state: input.state,
        dedupSeconds: input.loaded.doc.alertDedupSeconds,
      });
      return;
    }
    await failover({
      agents: input.agents,
      agentId,
      turnId: input.turn.turnId,
      rule,
      text: input.text,
      state: input.state,
      dedupSeconds: input.loaded.doc.alertDedupSeconds,
    });
  }

  async function admit(turn: TurnInput, agents: AgentClient, loaded: LoadedRules): Promise<boolean> {
    const role = turn.agent.metadata.neonFailoverRole;
    if (role === "excluded") return false;
    if (role === "architect") return true;
    const title = turn.agent.title ?? "";
    if (loaded.doc.excludeTitlePatterns.some((pattern) => pattern && title.includes(pattern))) {
      logger.info(`ignore ${turn.agent.id}: title matches an excluded role`);
      return false;
    }
    let snapshot: AgentSnapshotView | null;
    try {
      snapshot = await agents.refresh(turn.agent.id);
    } catch {
      logger.error(`refresh failed for ${turn.agent.id}`);
      return false;
    }
    if (!snapshot) return false;
    if (snapshot.model !== loaded.doc.architectModel) return false;
    if (snapshot.currentModeId === "full-access") return false;
    return true;
  }

  async function extract(turn: TurnInput, agents: AgentClient): Promise<{ sourceKind: SourceKind; text: string } | null> {
    const warnings: string[] = [];
    if (turn.turnId === null) {
      logger.info(`turn has no turnId, skip timeline for ${turn.agent.id}`);
    } else {
      try {
        const entries = await agents.refetchTimeline(turn.agent.id, TAIL_TURN);
        const matched = entries.filter((entry) => entry.turnId === turn.turnId);
        if (matched.length === 0) logger.info(`timeline has no entries for turn ${turn.turnId}`);
        for (const entry of matched) {
          if (entry.itemType !== "assistant_message" || !entry.text) continue;
          warnings.push(...extractWarningBlocks(entry.text));
        }
      } catch {
        logger.error(`timeline refetch failed for ${turn.agent.id}`);
      }
    }
    if (turn.outcome.kind === "completed" && warnings.length === 0) return null;
    const sourceKind: SourceKind = turn.outcome.kind === "completed" ? "completed_warning" : turn.outcome.kind;
    const text = combineTexts([outcomeText(turn.outcome), ...warnings]) || "(empty)";
    return { sourceKind, text };
  }

  async function commitLaunchSlot(input: OpenSlotInput, captured: number | null, openedAt: number, openId: number): Promise<void> {
    const state = await loadState();
    const pendingAt = Date.parse(state.pendingSwitchVerify[input.agentId]?.switchedAt ?? "");
    const newerAgent = (agentBindSerial.get(input.agentId) ?? 0) > openId
      || (Number.isFinite(pendingAt) && pendingAt > openedAt);
    const newerActive = activeBindSerial > openId;
    let changed = false;
    if (!newerAgent && captured !== null) {
      const existing = state.agentLaunchSlots[input.agentId];
      if (existing === undefined || input.purpose === "interactive") {
        if (existing !== captured) {
          state.agentLaunchSlots[input.agentId] = captured;
          changed = true;
        }
        agentBindSerial.set(input.agentId, openId);
      }
    } else if (!newerAgent && captured === null && state.agentLaunchSlots[input.agentId] === undefined) {
      const fallback = newerActive ? null : state.lastKnownActiveSlot;
      if (fallback !== null) {
        state.agentLaunchSlots[input.agentId] = fallback;
        agentBindSerial.set(input.agentId, openId);
        changed = true;
      }
    }
    if (!newerActive && !newerAgent && captured !== null) {
      if (state.lastKnownActiveSlot !== captured) {
        state.lastKnownActiveSlot = captured;
        changed = true;
      }
      if (openId > activeBindSerial) activeBindSerial = openId;
    }
    if (changed) await saveState(state);
  }

  return {
    async init(): Promise<void> {
      if (stopped) return;
      try {
        await rules.load();
      } catch {
        logger.error("rules init failed");
      }
    },

    async assignRole(input: CreateRoleInput): Promise<Record<string, JsonValue> | undefined> {
      if (stopped) return undefined;
      return mutex.run(async () => {
        const loaded = await rules.load();
        const role = classifyIdentity(loaded.doc, input);
        if (!role) return undefined;
        return { ...(input.metadata ?? {}), neonFailoverRole: role };
      });
    },

    async rememberLaunchSlot(input: OpenSlotInput): Promise<void> {
      if (stopped || input.provider !== "antigravity" || input.background || input.purpose === "history") return;
      const openedAt = deps.clock.now();
      const openId = nextSerial();
      const captured = listSlots(deps.command, launchSlotTimeoutMs, openedAt)
        .then((slots) => slots.activeAccountNumber)
        .catch(() => {
          logger.error("aswap list failed while recording launch slot");
          return null;
        });
      const work = captured.then((active) => mutex.run(() => commitLaunchSlot(input, active, openedAt, openId)));
      const guarded = work.catch(() => {
        logger.error("launch slot record failed");
      });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, launchSlotTimeoutMs);
        guarded.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },

    async handleTurn(turn: TurnInput, agents: AgentClient): Promise<void> {
      if (stopped) return;
      try {
        const agent = turn.agent;
        if (agent.provider !== "antigravity" || agent.background || agent.parentAgentId !== null) return;
        if (agent.metadata.neonFailoverRole === "excluded") return;
        const loaded = await mutex.run(() => rules.load());
        if (!(await admit(turn, agents, loaded))) return;
        const extracted = await extract(turn, agents);
        await mutex.run(async () => {
          const fresh = await rules.load();
          const state = await loadState();
          if (!extracted) {
            const retryPrefix = `${agent.id}:`;
            const hadRetry = Object.keys(state.ruleRetries).some((key) => key.startsWith(retryPrefix));
            if (state.pendingSwitchVerify[agent.id] || hadRetry) {
              delete state.pendingSwitchVerify[agent.id];
              for (const key of Object.keys(state.ruleRetries)) {
                if (key.startsWith(retryPrefix)) delete state.ruleRetries[key];
              }
              await saveState(state);
            }
          } else {
            await dispatch({
              agents,
              turn,
              sourceKind: extracted.sourceKind,
              text: extracted.text,
              loaded: fresh,
              state,
            });
          }
          await alertRulesFile(state, fresh, agent.id);
        });
      } catch {
        logger.error(`turn hook failed for ${turn.agent.id}`);
      }
    },

    dispose(): void {
      stopped = true;
    },
  };
}
