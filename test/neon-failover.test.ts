import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { parseSlotList } from "../server/adapters.js";
import { createFailoverEngine, type FailoverEngine } from "../server/engine.js";
import {
  DEFAULT_RELOAD_CONTINUE_PROMPT,
  builtinRules,
  extractWarningBlocks,
  parseResetTime,
  redactSecrets,
  renderContinuePrompt,
} from "../server/rules.js";
import type {
  AgentClient,
  AgentSnapshotView,
  FailoverState,
  JsonValue,
  NotifyStatus,
  TimelineEntry,
  TimelineRefetchOptions,
  TurnAgent,
  TurnInput,
  TurnOutcome,
} from "../server/types.js";

const T0 = Date.parse("2026-12-20T00:00:00.000Z");
const SECRET_EMAIL = "secret.user@example.com";
const BACKUP_EMAIL = "backup.user@example.com";
const SECRET_TOKEN = "ya29.SECRETTOKEN";

interface AccountFixture {
  number: number;
  disabled?: boolean;
  quarantined?: boolean;
  email?: string;
  resetsAt?: string | null;
  usage?: Record<string, { resetsAt?: string; usedPct?: number; remainingPct?: number }> | null;
}

interface World {
  active: number | null;
  accounts: AccountFixture[];
  omitSwitchSlot: boolean;
  failList: boolean;
  failSwitch: boolean;
  holdList: Promise<void> | null;
  holdSwitch: Promise<void> | null;
}

interface Harness {
  engine: FailoverEngine;
  root: string;
  rulesPath: string;
  statePath: string;
  calls: Array<{ command: string; args: string[]; timeoutMs: number }>;
  notes: Array<{ title: string; body: string; key: string; agentId: string }>;
  logs: string[];
  world: World;
  agents: {
    refreshCalls: number;
    reloadCalls: number;
    sends: Array<{ id: string; text: string; activeTurnBehavior: string }>;
    refetchOptions: TimelineRefetchOptions[];
    timeline: TimelineEntry[];
    snapshot: AgentSnapshotView;
    queue: AgentSnapshotView[] | null;
    failReload: boolean;
    failSend: boolean;
    throwOnRefresh: Set<number>;
    nullOnRefresh: Set<number>;
    onReload: (() => void) | null;
  };
  now: number;
  client: AgentClient;
  cleanup: () => Promise<void>;
}

function idleSnapshot(over: Partial<AgentSnapshotView> = {}): AgentSnapshotView {
  return {
    status: "idle",
    model: "gemini-4-neon",
    currentModeId: "plan",
    title: "架构师",
    activeTurn: null,
    ...over,
  };
}

function architect(id = "agent-1", metadata: Record<string, JsonValue> = { neonFailoverRole: "architect" }): TurnAgent {
  return {
    id,
    provider: "antigravity",
    background: false,
    parentAgentId: null,
    title: "架构师",
    metadata,
  };
}

function turn(agent: TurnAgent, outcome: TurnOutcome, turnId: string | null = "turn-1"): TurnInput {
  return { agent, outcome, turnId };
}

function quotaFailed(message = "quota exhausted. Resets in 1h"): TurnOutcome {
  return { kind: "failed", error: { code: "RESOURCE_EXHAUSTED", message } };
}

function listJson(world: World): string {
  return JSON.stringify({
    schemaVersion: 1,
    activeAccountNumber: world.active,
    token: SECRET_TOKEN,
    accounts: world.accounts.map((account) => ({
      number: account.number,
      email: account.email ?? (account.number === world.active ? SECRET_EMAIL : BACKUP_EMAIL),
      disabled: account.disabled ?? false,
      quarantined: account.quarantined ?? false,
      usage: account.usage !== undefined
        ? account.usage
        : account.resetsAt === undefined
          ? null
          : { "gemini-5h": { usedPct: 100, resetsAt: account.resetsAt } },
    })),
  });
}

function switchJson(slot: number): string {
  return JSON.stringify({
    schemaVersion: 1,
    switched: true,
    from: { number: 2, email: SECRET_EMAIL, alias: null },
    to: { number: slot, email: BACKUP_EMAIL, alias: null },
    reason: "manual",
    verified: null,
    token: SECRET_TOKEN,
  });
}

async function makeHarness(options: { launchSlotTimeoutMs?: number; notify?: () => NotifyStatus } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "neon-failover-"));
  const rulesPath = join(root, "neon-failover-rules.json");
  const statePath = join(root, "neon-failover-state.json");
  const calls: Harness["calls"] = [];
  const notes: Harness["notes"] = [];
  const logs: string[] = [];
  const world: World = {
    active: 2,
    accounts: [
      { number: 1, resetsAt: "2026-12-20T04:00:00.000Z" },
      { number: 2, resetsAt: "2026-12-20T04:00:00.000Z" },
    ],
    omitSwitchSlot: false,
    failList: false,
    failSwitch: false,
    holdList: null,
    holdSwitch: null,
  };
  const agents: Harness["agents"] = {
    refreshCalls: 0,
    reloadCalls: 0,
    sends: [],
    refetchOptions: [],
    timeline: [],
    snapshot: idleSnapshot(),
    queue: null,
    failReload: false,
    failSend: false,
    throwOnRefresh: new Set<number>(),
    nullOnRefresh: new Set<number>(),
    onReload: null,
  };
  const clock = { now: T0 };
  const engine = createFailoverEngine({
    rulesPath,
    statePath,
    launchSlotTimeoutMs: options.launchSlotTimeoutMs,
    clock: { now: () => clock.now },
    logger: {
      info(message) { logs.push(message); },
      error(message) { logs.push(message); },
    },
    notify: {
      async send(input) {
        notes.push(input);
        return options.notify ? options.notify() : "sent";
      },
    },
    command: {
      async exec(command, args, execOptions) {
        calls.push({ command, args, timeoutMs: execOptions.timeoutMs });
        if (command === "powershell.exe") return { stdout: "", stderr: "" };
        if (command !== "aswap") throw new Error("unexpected command");
        if (args[0] === "list") {
          if (world.holdList) await world.holdList;
          if (world.failList) throw new Error(`list failed ${SECRET_EMAIL} ${SECRET_TOKEN}`);
          return { stdout: listJson(world), stderr: "" };
        }
        if (args[0] === "switch") {
          if (world.holdSwitch) await world.holdSwitch;
          if (world.failSwitch) throw new Error(`switch failed ${SECRET_EMAIL} ${SECRET_TOKEN}`);
          const slot = Number(args[1]);
          world.active = slot;
          if (world.omitSwitchSlot) return { stdout: JSON.stringify({ schemaVersion: 1, switched: true, token: SECRET_TOKEN }), stderr: "" };
          return { stdout: switchJson(slot), stderr: "" };
        }
        throw new Error("unexpected aswap args");
      },
    },
  });
  const client: AgentClient = {
    async refresh() {
      agents.refreshCalls += 1;
      if (agents.throwOnRefresh.has(agents.refreshCalls)) throw new Error("refresh failed");
      if (agents.nullOnRefresh.has(agents.refreshCalls)) return null;
      if (agents.queue && agents.queue.length > 0) return agents.queue.shift() ?? null;
      return agents.snapshot;
    },
    async reload() {
      agents.reloadCalls += 1;
      agents.onReload?.();
      if (agents.failReload) throw new Error("reload failed");
    },
    async send(id, text, sendOptions) {
      agents.sends.push({ id, text, activeTurnBehavior: sendOptions.activeTurnBehavior });
      if (agents.failSend) throw new Error("send failed");
    },
    async refetchTimeline(_id, refetchOptions) {
      agents.refetchOptions.push(refetchOptions);
      return agents.timeline;
    },
  };
  return {
    engine,
    root,
    rulesPath,
    statePath,
    calls,
    notes,
    logs,
    world,
    agents,
    get now() { return clock.now; },
    set now(value: number) { clock.now = value; },
    client,
    async cleanup() {
      engine.dispose();
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function readState(harness: Harness): Promise<FailoverState> {
  return JSON.parse(await readFile(harness.statePath, "utf8")) as FailoverState;
}

async function readRules(harness: Harness): Promise<{ rules: Array<{ id: string }> }> {
  return JSON.parse(await readFile(harness.rulesPath, "utf8")) as { rules: Array<{ id: string }> };
}

function aswapCalls(harness: Harness, name?: string): Harness["calls"] {
  return harness.calls.filter((call) => call.command === "aswap" && (name === undefined || call.args[0] === name));
}

function beeps(harness: Harness): Harness["calls"] {
  return harness.calls.filter((call) => call.command === "powershell.exe");
}

function assertBeep(call: { args: string[]; timeoutMs: number } | undefined): void {
  assert.ok(call);
  assert.deepEqual(call.args.slice(0, 2), ["-NoProfile", "-Command"]);
  const script = call.args[2] ?? "";
  assert.equal(script.match(/\[console\]::beep\(1046,650\)/g)?.length, 3);
  assert.equal(script.match(/Start-Sleep -Milliseconds 260/g)?.length, 2);
  assert.ok(call.timeoutMs >= 3 * (650 + 260) + 5000);
}

function dumped(harness: Harness, stateText = ""): string {
  return `${stateText}\n${harness.logs.join("\n")}\n${JSON.stringify(harness.notes)}`;
}

function assertNoSecrets(text: string): void {
  assert.equal(text.includes(SECRET_EMAIL), false);
  assert.equal(text.includes(BACKUP_EMAIL), false);
  assert.equal(text.includes(SECRET_TOKEN), false);
  assert.equal(text.includes("ya29"), false);
}

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(async (root) => rm(root, { recursive: true, force: true })));
});

async function openHarness(options?: { launchSlotTimeoutMs?: number; notify?: () => NotifyStatus }): Promise<Harness> {
  const harness = await makeHarness(options);
  roots.push(harness.root);
  return harness;
}

const architectPrompt = [
  "你是「架构师 · Neon」，负责任务拆分和交付边界。",
  "x".repeat(240),
  "正文会请「检查员 · Neon」和「小青」复核，这不是当前角色。",
].join("\n");

describe("warning extraction and reset parsing", () => {
  test("keeps a whole warning and a trailing warning block", () => {
    assert.deepEqual(
      extractWarningBlocks("⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use."),
      ["⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use."],
    );
    assert.deepEqual(
      extractWarningBlocks("结论如下。\n⚠ RESOURCE_EXHAUSTED: hit your usage limit."),
      ["⚠ RESOURCE_EXHAUSTED: hit your usage limit."],
    );
    assert.deepEqual(extractWarningBlocks("正文提到 ⚠ usage limit，但不是告警行。\n正常结束。"), []);
    assert.deepEqual(
      extractWarningBlocks("⚠ FAILED_PRECONDITION (code 400):\nUser location is not supported for the API use."),
      ["⚠ FAILED_PRECONDITION (code 400):\nUser location is not supported for the API use."],
    );
    assert.deepEqual(
      extractWarningBlocks("⚠ RESOURCE_EXHAUSTED: usage limit reached.\nResets in 1h"),
      ["⚠ RESOURCE_EXHAUSTED: usage limit reached.\nResets in 1h"],
    );
    assert.deepEqual(
      extractWarningBlocks("结论如下。\n\n⚠ RESOURCE_EXHAUSTED: usage limit reached.\nResets in 1h"),
      ["⚠ RESOURCE_EXHAUSTED: usage limit reached.\nResets in 1h"],
    );
    assert.deepEqual(extractWarningBlocks("正文中间段落引用 ⚠ usage limit。\n\n正常回复，本轮已经完成。"), []);
    const locationTail = "⚠ FAILED_PRECONDITION (code 400):\nUser location is not supported for the API use.";
    assert.deepEqual(extractWarningBlocks(`正常正文。\n${locationTail}`), [locationTail]);
    assert.deepEqual(extractWarningBlocks(`正常正文。\r\n${locationTail.replace(/\n/g, "\r\n")}`), [locationTail]);
    assert.deepEqual(
      extractWarningBlocks("正常正文。\n⚠ RESOURCE_EXHAUSTED\nResets in 1h"),
      ["⚠ RESOURCE_EXHAUSTED\nResets in 1h"],
    );
    assert.deepEqual(extractWarningBlocks("文中提到 ⚠ 符号"), []);
    assert.deepEqual(extractWarningBlocks("前面段落出现 ⚠ FAILED_PRECONDITION。\n\n正常回复，本轮已经完成。"), []);
  });

  test("parses Resets in durations and redacts secrets", () => {
    assert.equal(parseResetTime("Resets in 1h30m", T0), new Date(T0 + 90 * 60_000).toISOString());
    assert.equal(parseResetTime("Resets in 4h42m2s", T0), new Date(T0 + ((4 * 3600) + (42 * 60) + 2) * 1000).toISOString());
    assert.equal(parseResetTime("no reset here", T0), null);
    const redacted = redactSecrets(`fail ${SECRET_EMAIL} token=${SECRET_TOKEN} sk-SECRETKEYVALUE api AIzaSySECRETKEYVALUE`);
    assertNoSecrets(redacted);
    assert.equal(redacted.includes("sk-SECRETKEYVALUE"), false);
    assert.equal(redacted.includes("AIzaSySECRETKEYVALUE"), false);
    const quoted = redactSecrets('{"api_key":"DUMMY_KEY","password":"DUMMY_PW"} token: DUMMY_KV');
    assert.equal(quoted.includes("DUMMY_KEY"), false);
    assert.equal(quoted.includes("DUMMY_PW"), false);
    assert.equal(quoted.includes("DUMMY_KV"), false);
    assert.match(renderContinuePrompt(undefined, 2), /槽位 2/);
    assert.match(renderContinuePrompt(undefined, 2), /勿重复派工/);
    assert.equal(renderContinuePrompt("去槽位 {{slot}} 继续", 1), "去槽位 1 继续");
    assert.match(builtinRules().rules[0]?.continuePrompt ?? "", /\{\{slot\}\}/);
    assert.deepEqual(builtinRules().includeIdentityPatterns, ["你是「架构师 · Neon」"]);
  });
});

describe("role filter", () => {
  test("marks the architect prompt and keeps existing metadata", async () => {
    const harness = await openHarness();
    const metadata = await harness.engine.assignRole({
      provider: "antigravity",
      systemPrompt: architectPrompt,
      metadata: { ticket: "T-1", n: 2, ok: true },
    });
    assert.equal(metadata?.neonFailoverRole, "architect");
    assert.equal(metadata?.ticket, "T-1");
    assert.equal(metadata?.n, 2);
    assert.equal(metadata?.ok, true);
    const inside = await harness.engine.assignRole({
      provider: "antigravity",
      systemPrompt: "你是「架构师 · Neon」。请不要把「检查员 · Neon」或小青当成自己。",
      metadata: { keep: "yes" },
    });
    assert.equal(inside?.neonFailoverRole, "architect");
    assert.equal(inside?.keep, "yes");
  });

  test("excludes inspector and xiaoqing, and does not tag a prompt without an identity", async () => {
    const harness = await openHarness();
    const inspector = await harness.engine.assignRole({
      provider: "antigravity",
      systemPrompt: "你是「检查员 · Neon」，只做只读复核。",
    });
    const xiaoqing = await harness.engine.assignRole({
      provider: "antigravity",
      systemPrompt: "你是小青，负责测试执行。",
    });
    const untagged = await harness.engine.assignRole({
      provider: "antigravity",
      metadata: { ticket: "T-1" },
    });
    const otherProvider = await harness.engine.assignRole({
      provider: "codex",
      systemPrompt: architectPrompt,
    });
    assert.equal(inspector?.neonFailoverRole, "excluded");
    assert.equal(xiaoqing?.neonFailoverRole, "excluded");
    assert.equal(untagged, undefined);
    assert.equal(otherProvider, undefined);
  });

  test("ignores excluded, background, and child sessions", async () => {
    const harness = await openHarness();
    await harness.engine.handleTurn(turn(
      architect("inspector", { neonFailoverRole: "excluded" }),
      quotaFailed(),
    ), harness.client);
    await harness.engine.handleTurn(turn(
      { ...architect("bg"), background: true },
      quotaFailed(),
    ), harness.client);
    await harness.engine.handleTurn(turn(
      { ...architect("child"), parentAgentId: "parent-1" },
      quotaFailed(),
    ), harness.client);
    assert.equal(aswapCalls(harness).length, 0);
    assert.equal(beeps(harness).length, 0);
    assert.equal(harness.agents.refreshCalls, 0);
    assert.equal(harness.agents.refetchOptions.length, 0);
  });

  test("admits an old architect session from refresh and rejects other titles, models, and modes", async () => {
    const harness = await openHarness();
    harness.agents.snapshot = idleSnapshot();
    await harness.engine.handleTurn(turn(
      architect("old", {}),
      quotaFailed(),
    ), harness.client);
    assert.equal(aswapCalls(harness, "switch").length, 1);

    const titled = await openHarness();
    titled.agents.snapshot = idleSnapshot();
    await titled.engine.handleTurn(turn(
      { ...architect("titled", {}), title: "检查员复核" },
      quotaFailed(),
    ), titled.client);
    assert.equal(titled.agents.refreshCalls, 0);
    assert.equal(aswapCalls(titled).length, 0);

    const mode = await openHarness();
    mode.agents.snapshot = idleSnapshot({ currentModeId: "full-access" });
    await mode.engine.handleTurn(turn(architect("mode", {}), quotaFailed()), mode.client);
    assert.equal(aswapCalls(mode).length, 0);

    const model = await openHarness();
    model.agents.snapshot = idleSnapshot({ model: "other-model" });
    await model.engine.handleTurn(turn(architect("model", {}), quotaFailed()), model.client);
    assert.equal(aswapCalls(model).length, 0);
  });
});

describe("dual channel warnings", () => {
  test("a trailing location warning alerts without calling aswap", async () => {
    const harness = await openHarness();
    harness.agents.timeline = [{
      turnId: "turn-1",
      itemType: "assistant_message",
      text: "结论如下。\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.",
    }];
    await harness.engine.handleTurn(turn(architect(), { kind: "completed" }), harness.client);
    assert.equal(aswapCalls(harness).length, 0);
    assert.equal(harness.notes.length, 1);
    assert.equal(harness.notes[0]?.title, "架构师地区限制");
    assert.match(harness.notes[0]?.body ?? "", /VPN|代理/);
    assertBeep(beeps(harness)[0]);
    assert.deepEqual(harness.agents.refetchOptions[0], { direction: "tail", limit: 1, wholeTurns: true });
  });

  test("a warning mark inside the body does not fire", async () => {
    const harness = await openHarness();
    harness.agents.timeline = [{
      turnId: "turn-1",
      itemType: "assistant_message",
      text: "这里只是引用 ⚠ usage limit 和 RESOURCE_EXHAUSTED。\n正常结束。",
    }, {
      turnId: "turn-1",
      itemType: "assistant_message",
      text: "正文中间段落引用 ⚠ usage limit。\n\n正常回复，本轮已经完成。",
    }];
    await harness.engine.handleTurn(turn(architect(), { kind: "completed" }), harness.client);
    assert.equal(aswapCalls(harness).length, 0);
    assert.equal(beeps(harness).length, 0);
    assert.equal(harness.notes.length, 0);
  });

  test("a trailing quota warning switches slots", async () => {
    const harness = await openHarness();
    harness.agents.timeline = [{
      turnId: "turn-1",
      itemType: "assistant_message",
      text: "本轮未能继续。\n⚠ RESOURCE_EXHAUSTED: hit your usage limit. Resets in 1h.",
    }];
    await harness.engine.handleTurn(turn(architect(), { kind: "completed" }), harness.client);
    assert.deepEqual(aswapCalls(harness, "switch")[0]?.args, ["switch", "1", "--json", "--no-verify"]);
    assert.equal(beeps(harness).length, 0);
    assert.match(harness.agents.sends[0]?.text ?? "", /勿重复派工/);
    assert.match(harness.agents.sends[0]?.text ?? "", /槽位 1/);
    assert.equal(harness.agents.sends[0]?.activeTurnBehavior, "queue");
  });
});

describe("rules engine", () => {
  test("creates the default rules file", async () => {
    const harness = await openHarness();
    await harness.engine.handleTurn(turn(architect(), { kind: "canceled", reason: "user_canceled" }), harness.client);
    const doc = await readRules(harness);
    assert.deepEqual(doc.rules.map((rule) => rule.id), builtinRules().rules.map((rule) => rule.id));
    assert.equal(beeps(harness).length, 0);
    assert.equal(harness.notes.length, 0);
  });

  test("hot-reloads a custom rule and skips an invalid pattern", async () => {
    const harness = await openHarness();
    await harness.engine.handleTurn(turn(architect(), { kind: "canceled", reason: "user_canceled" }), harness.client);
    const doc = JSON.parse(await readFile(harness.rulesPath, "utf8")) as { rules: unknown[] };
    doc.rules.unshift({
      id: "custom_disk",
      enabled: true,
      description: "磁盘满先忽略",
      match: { sourceKinds: ["failed"], anyPatterns: ["DISK_FULL"], caseInsensitive: true },
      action: "ignore",
    });
    await writeFile(harness.rulesPath, JSON.stringify(doc, null, 2));
    await utimes(harness.rulesPath, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
    await harness.engine.handleTurn(turn(architect(), { kind: "failed", error: { message: "DISK_FULL" } }, "turn-2"), harness.client);
    assert.equal(harness.notes.length, 0);
    assert.equal(beeps(harness).length, 0);

    doc.rules[0] = {
      id: "custom_disk",
      enabled: true,
      description: "磁盘满改为告警",
      match: { sourceKinds: ["failed"], anyPatterns: ["DISK_FULL"], caseInsensitive: true },
      action: "alert_user",
      notificationTitle: "自定义磁盘规则",
      notificationBody: "磁盘满了。",
    };
    await writeFile(harness.rulesPath, JSON.stringify(doc, null, 2));
    await utimes(harness.rulesPath, new Date(Date.now() + 4000), new Date(Date.now() + 4000));
    await harness.engine.handleTurn(turn(architect(), { kind: "failed", error: { message: "DISK_FULL" } }, "turn-3"), harness.client);
    assert.equal(harness.notes.at(-1)?.title, "自定义磁盘规则");
    assert.equal(aswapCalls(harness).length, 0);

    const invalid = {
      version: 1,
      rules: [
        {
          id: "bad_pattern",
          enabled: true,
          description: "坏正则",
          match: { sourceKinds: ["failed"], anyPatterns: ["("] },
          action: "ignore",
        },
        {
          id: "after_bad",
          enabled: true,
          description: "后面的规则",
          match: { sourceKinds: ["failed"], anyPatterns: ["AFTER_BAD"], caseInsensitive: true },
          action: "alert_user",
          notificationTitle: "坏规则之后",
          notificationBody: "命中了后面的规则。",
        },
      ],
    };
    await writeFile(harness.rulesPath, JSON.stringify(invalid, null, 2));
    await utimes(harness.rulesPath, new Date(Date.now() + 6000), new Date(Date.now() + 6000));
    await harness.engine.handleTurn(turn(architect(), { kind: "failed", error: { message: "AFTER_BAD" } }, "turn-4"), harness.client);
    assert.equal(harness.notes.at(-1)?.title, "坏规则之后");
    assert.equal(harness.logs.some((line) => line.includes("skip rule bad_pattern")), true);
  });

  test("falls back to builtin rules and alerts when the file is corrupt", async () => {
    const harness = await openHarness();
    await writeFile(harness.rulesPath, "{");
    await harness.engine.handleTurn(turn(architect(), quotaFailed()), harness.client);
    assert.equal(aswapCalls(harness, "switch").length, 1);
    assert.equal(harness.notes.some((note) => note.title === "故障转移规则文件无效"), true);
    await harness.engine.handleTurn(turn(architect(), quotaFailed(), "turn-2"), harness.client);
    assert.equal(harness.notes.filter((note) => note.title === "故障转移规则文件无效").length, 1);
  });

  test("reload_continue alerts after maxRetries", async () => {
    const harness = await openHarness();
    await writeFile(harness.rulesPath, JSON.stringify({
      version: 1,
      alertDedupSeconds: 60,
      rules: [{
        id: "retry_net",
        enabled: true,
        description: "网络抖动原地重试",
        match: { sourceKinds: ["failed"], anyPatterns: ["NET_BLIP"], caseInsensitive: true },
        action: "reload_continue",
        maxRetries: 2,
        continuePrompt: "continue",
        notificationTitle: "重试已用尽",
        notificationBody: "原地重试达到上限。",
      }],
    }, null, 2));
    const blip: TurnOutcome = { kind: "failed", error: { message: "NET_BLIP" } };
    await harness.engine.handleTurn(turn(architect(), blip, "turn-1"), harness.client);
    await harness.engine.handleTurn(turn(architect(), blip, "turn-2"), harness.client);
    assert.equal(harness.agents.reloadCalls, 2);
    assert.equal(harness.agents.sends.length, 2);
    assert.equal(harness.agents.sends[0]?.text, "continue");
    assert.equal(beeps(harness).length, 0);
    assert.equal(aswapCalls(harness, "switch").length, 0);
    await harness.engine.handleTurn(turn(architect(), blip, "turn-3"), harness.client);
    assert.equal(harness.agents.reloadCalls, 2);
    assert.equal(harness.notes.at(-1)?.title, "重试已用尽");
    assertBeep(beeps(harness)[0]);
  });
});

describe("quota failover", () => {
  test("switches with cached list and no-verify, then reloads and continues", async () => {
    const harness = await openHarness();
    await writeFile(harness.statePath, JSON.stringify({
      ...emptyLike(),
      lastKnownActiveSlot: 2,
      agentLaunchSlots: { "agent-1": 2 },
    }, null, 2));
    await harness.engine.handleTurn(turn(architect(), quotaFailed()), harness.client);
    assert.deepEqual(aswapCalls(harness, "list")[0]?.args, ["list", "--json", "--cached"]);
    assert.equal(aswapCalls(harness, "list")[0]?.timeoutMs, 15_000);
    assert.deepEqual(aswapCalls(harness, "switch")[0]?.args, ["switch", "1", "--json", "--no-verify"]);
    assert.equal(aswapCalls(harness, "switch")[0]?.timeoutMs, 20_000);
    assert.equal(harness.agents.reloadCalls, 1);
    assert.equal(harness.agents.sends[0]?.id, "agent-1");
    assert.equal(harness.agents.sends[0]?.activeTurnBehavior, "queue");
    assert.match(harness.agents.sends[0]?.text ?? "", /勿重复派工/);
    assert.match(harness.agents.sends[0]?.text ?? "", /槽位 1/);
    assert.equal(beeps(harness).length, 0);
    const state = await readState(harness);
    assert.equal(state.agentLaunchSlots["agent-1"], 1);
    assert.equal(state.pendingSwitchVerify["agent-1"]?.targetSlot, 1);
    assert.equal(state.slots["2"]?.limitedUntil, "2026-12-20T01:00:00.000Z");
    assert.equal(state.slots["1"], undefined);
    assert.equal(state.lastKnownActiveSlot, 1);

    harness.agents.timeline = [{ turnId: "turn-2", itemType: "assistant_message", text: "继续完成了。" }];
    await harness.engine.handleTurn(turn(architect(), { kind: "completed" }, "turn-2"), harness.client);
    const cleared = await readState(harness);
    assert.equal(cleared.pendingSwitchVerify["agent-1"], undefined);
  });

  test("uses a future usage resetsAt when the error text has no duration", async () => {
    const harness = await openHarness();
    await harness.engine.handleTurn(turn(
      architect(),
      { kind: "failed", error: { message: "usage limit reached" } },
    ), harness.client);
    const state = await readState(harness);
    assert.equal(state.slots["2"]?.limitedUntil, "2026-12-20T04:00:00.000Z");
  });

  test("skips disabled and quarantined slots", async () => {
    const harness = await openHarness();
    harness.world.accounts = [
      { number: 1, disabled: true },
      { number: 3, quarantined: true },
      { number: 4 },
      { number: 2 },
    ];
    await harness.engine.handleTurn(turn(architect(), quotaFailed()), harness.client);
    assert.equal(aswapCalls(harness, "switch")[0]?.args[1], "4");
  });

  test("confirms the active slot with a second list when switch JSON omits it", async () => {
    const harness = await openHarness();
    harness.world.omitSwitchSlot = true;
    await harness.engine.handleTurn(turn(architect(), quotaFailed()), harness.client);
    assert.equal(aswapCalls(harness, "switch").length, 1);
    assert.equal(aswapCalls(harness, "list").length, 2);
    assert.equal(harness.agents.reloadCalls, 1);
  });
});

describe("concurrent workspaces", () => {
  test("cools only the launching slot and skips a second switch", async () => {
    const harness = await openHarness();
    await writeFile(harness.statePath, JSON.stringify({
      ...emptyLike(),
      lastKnownActiveSlot: 2,
      agentLaunchSlots: { "agent-a": 2, "agent-b": 2 },
    }, null, 2));
    await harness.engine.handleTurn(turn(architect("agent-a"), quotaFailed(), "turn-a"), harness.client);
    await harness.engine.handleTurn(turn(architect("agent-b"), quotaFailed(), "turn-b"), harness.client);
    assert.equal(aswapCalls(harness, "switch").length, 1);
    assert.equal(harness.agents.reloadCalls, 2);
    assert.equal(harness.agents.sends.length, 2);
    assert.equal(beeps(harness).length, 0);
    const state = await readState(harness);
    assert.equal(state.slots["1"], undefined);
    assert.ok(state.slots["2"]);
    assert.equal(state.agentLaunchSlots["agent-b"], 1);
    assertNoSecrets(JSON.stringify(state));
  });
});

describe("active turn guard", () => {
  test("does not switch or reload when a newer turn is already running", async () => {
    const harness = await openHarness();
    harness.agents.snapshot = idleSnapshot({
      status: "running",
      activeTurn: { turnId: "turn-new" },
    });
    await harness.engine.handleTurn(turn(architect(), quotaFailed(), "turn-old"), harness.client);
    assert.equal(aswapCalls(harness).length, 0);
    assert.equal(harness.agents.reloadCalls, 0);
    assert.equal(harness.logs.some((line) => line.includes("newer turn")), true);
  });

  test("switches, then abandons reload when a newer turn starts", async () => {
    const harness = await openHarness();
    harness.agents.queue = [
      idleSnapshot(),
      idleSnapshot({ status: "running", activeTurn: { turnId: "turn-new" } }),
    ];
    await harness.engine.handleTurn(turn(architect(), quotaFailed(), "turn-old"), harness.client);
    assert.equal(aswapCalls(harness, "switch").length, 1);
    assert.equal(harness.agents.reloadCalls, 0);
    assert.equal(harness.agents.sends.length, 0);
  });
});

describe("exhausted slots and resume failure", () => {
  test("a second quota hit within 90s cools both slots and alerts", async () => {
    const harness = await openHarness();
    await writeFile(harness.statePath, JSON.stringify({
      ...emptyLike(),
      lastKnownActiveSlot: 2,
      agentLaunchSlots: { "agent-1": 2 },
    }, null, 2));
    await harness.engine.handleTurn(turn(architect(), quotaFailed(), "turn-1"), harness.client);
    harness.now = T0 + 1000;
    await harness.engine.handleTurn(turn(architect(), quotaFailed(), "turn-2"), harness.client);
    assert.equal(aswapCalls(harness, "switch").length, 1);
    const state = await readState(harness);
    assert.ok(Date.parse(state.slots["1"]?.limitedUntil ?? "") > harness.now);
    assert.ok(Date.parse(state.slots["2"]?.limitedUntil ?? "") > harness.now);
    assert.equal(state.pendingSwitchVerify["agent-1"], undefined);
    assert.match(harness.notes.at(-1)?.body ?? "", /槽位 1/);
    assert.match(harness.notes.at(-1)?.body ?? "", /槽位 2/);
    assert.match(harness.notes.at(-1)?.body ?? "", /最早恢复/);
    assertBeep(beeps(harness)[0]);
  });

  test("alerts when both slots are already cooling", async () => {
    const harness = await openHarness();
    await writeFile(harness.statePath, JSON.stringify({
      ...emptyLike(),
      lastKnownActiveSlot: 2,
      agentLaunchSlots: { "agent-1": 2 },
      slots: {
        "1": { limitedAt: new Date(T0).toISOString(), limitedUntil: "2026-12-20T05:00:00.000Z", reason: "quota_limit_failover" },
        "2": { limitedAt: new Date(T0).toISOString(), limitedUntil: "2026-12-20T04:00:00.000Z", reason: "quota_limit_failover" },
      },
    }, null, 2));
    await harness.engine.handleTurn(turn(architect(), quotaFailed()), harness.client);
    assert.equal(aswapCalls(harness, "switch").length, 0);
    assert.match(harness.notes[0]?.body ?? "", /最早恢复/);
    assertBeep(beeps(harness)[0]);
  });

  test("alerts when reload or send fails", async () => {
    const reload = await openHarness();
    reload.agents.failReload = true;
    await reload.engine.handleTurn(turn(architect(), quotaFailed()), reload.client);
    assert.equal(aswapCalls(reload, "switch").length, 1);
    assert.equal(reload.agents.sends.length, 0);
    assert.match(reload.notes[0]?.body ?? "", /槽位 1/);
    assert.equal((await readState(reload)).pendingSwitchVerify["agent-1"], undefined);
    assertBeep(beeps(reload)[0]);

    const send = await openHarness();
    send.agents.failSend = true;
    await send.engine.handleTurn(turn(architect(), quotaFailed()), send.client);
    assert.equal(send.agents.reloadCalls, 1);
    assert.match(send.notes[0]?.body ?? "", /槽位 1/);
    const state = await readState(send);
    assert.equal(state.pendingSwitchVerify["agent-1"], undefined);
    assert.equal(state.agentLaunchSlots["agent-1"], 1);
    assertBeep(beeps(send)[0]);
  });

  test("alerts when list or switch fails", async () => {
    const listed = await openHarness();
    listed.world.failList = true;
    await listed.engine.handleTurn(turn(architect(), quotaFailed()), listed.client);
    assert.equal(listed.agents.reloadCalls, 0);
    assert.equal(listed.notes.length, 1);
    assertBeep(beeps(listed)[0]);

    const switched = await openHarness();
    switched.world.failSwitch = true;
    await switched.engine.handleTurn(turn(architect(), quotaFailed()), switched.client);
    assert.equal(switched.agents.reloadCalls, 0);
    assert.equal(switched.notes.length, 1);
  });
});

describe("fallback alerts and user cancel", () => {
  test("unknown failures and abnormal cancels alert, user cancel does not", async () => {
    const harness = await openHarness();
    await harness.engine.handleTurn(turn(
      architect("fail"),
      { kind: "failed", error: { code: "ECONNRESET", message: "socket hang up" } },
      "turn-1",
    ), harness.client);
    await harness.engine.handleTurn(turn(
      architect("cancel"),
      { kind: "canceled", reason: "provider_closed" },
      "turn-2",
    ), harness.client);
    harness.agents.timeline = [{
      turnId: "turn-3",
      itemType: "assistant_message",
      text: "处理中断。\n⚠ unexpected executor stop",
    }];
    await harness.engine.handleTurn(turn(architect("warn"), { kind: "completed" }, "turn-3"), harness.client);
    assert.equal(aswapCalls(harness).length, 0);
    assert.equal(harness.notes.length, 3);
    assert.equal(beeps(harness).length, 3);

    const quiet = await openHarness();
    for (const reason of ["user_canceled", "cancelled", "interrupted_by_user"]) {
      await quiet.engine.handleTurn(turn(architect(), { kind: "canceled", reason }, reason), quiet.client);
    }
    assert.equal(quiet.notes.length, 0);
    assert.equal(beeps(quiet).length, 0);
    assert.equal(aswapCalls(quiet).length, 0);
  });
});

describe("privacy and suppressed notifications", () => {
  test("state, logs, and notifications do not keep email or token", async () => {
    const parsed = parseSlotList(listJson({
      active: 1,
      accounts: [{ number: 1, email: SECRET_EMAIL }],
      omitSwitchSlot: false,
      failList: false,
      failSwitch: false,
      holdList: null,
      holdSwitch: null,
    }), T0);
    assert.equal(JSON.stringify(parsed).includes(SECRET_EMAIL), false);
    assert.equal(JSON.stringify(parsed).includes("token"), false);

    const harness = await openHarness();
    await harness.engine.handleTurn(turn(architect(), quotaFailed(`quota exhausted for ${SECRET_EMAIL} token=${SECRET_TOKEN}. Resets in 1h`)), harness.client);
    harness.agents.timeline = [{
      turnId: "turn-2",
      itemType: "assistant_message",
      text: `⚠ User location is not supported for ${SECRET_EMAIL} token=${SECRET_TOKEN}`,
    }];
    await harness.engine.handleTurn(turn(architect(), { kind: "completed" }, "turn-2"), harness.client);
    const stateText = await readFile(harness.statePath, "utf8");
    assertNoSecrets(dumped(harness, stateText));
    assert.equal(stateText.includes("\"email\""), false);
  });

  test("plays the three beeps when notification is suppressed, and dedups per agent and rule", async () => {
    const suppressed = await openHarness({ notify: () => "suppressed" });
    suppressed.agents.timeline = [{
      turnId: "turn-1",
      itemType: "assistant_message",
      text: "⚠ FAILED_PRECONDITION: User location is not supported",
    }];
    await suppressed.engine.handleTurn(turn(architect(), { kind: "completed" }), suppressed.client);
    assert.equal(suppressed.notes.length, 1);
    assertBeep(beeps(suppressed)[0]);

    const harness = await openHarness();
    const warning: TimelineEntry = {
      turnId: "turn-1",
      itemType: "assistant_message",
      text: "⚠ User location is not supported",
    };
    harness.agents.timeline = [warning];
    await harness.engine.handleTurn(turn(architect("agent-a"), { kind: "completed" }, "turn-1"), harness.client);
    harness.agents.timeline = [{ ...warning, turnId: "turn-2" }];
    await harness.engine.handleTurn(turn(architect("agent-a"), { kind: "completed" }, "turn-2"), harness.client);
    assert.equal(beeps(harness).length, 1);
    assert.equal(harness.notes.length, 1);
    harness.agents.timeline = [{ ...warning, turnId: "turn-3" }];
    await harness.engine.handleTurn(turn(architect("agent-b"), { kind: "completed" }, "turn-3"), harness.client);
    assert.equal(beeps(harness).length, 2);
    harness.now = T0 + 61_000;
    harness.agents.timeline = [{ ...warning, turnId: "turn-4" }];
    await harness.engine.handleTurn(turn(architect("agent-a"), { kind: "completed" }, "turn-4"), harness.client);
    assert.equal(beeps(harness).length, 3);
  });
});

describe("launch slot recording", () => {
  test("records the active slot once and does not overwrite it", async () => {
    const harness = await openHarness();
    await harness.engine.rememberLaunchSlot({ agentId: "agent-1", provider: "antigravity", background: false });
    assert.equal(aswapCalls(harness, "list")[0]?.timeoutMs, 3000);
    assert.equal((await readState(harness)).agentLaunchSlots["agent-1"], 2);
    harness.world.active = 1;
    await harness.engine.rememberLaunchSlot({ agentId: "agent-1", provider: "antigravity", background: false });
    assert.equal((await readState(harness)).agentLaunchSlots["agent-1"], 2);
    await harness.engine.rememberLaunchSlot({ agentId: "bg", provider: "antigravity", background: true });
    assert.equal((await readState(harness)).agentLaunchSlots.bg, undefined);
  });

  test("returns while a slow list is still running", async () => {
    const harness = await openHarness({ launchSlotTimeoutMs: 40 });
    let release: () => void = () => {};
    harness.world.holdList = new Promise<void>((resolve) => { release = resolve; });
    const pending = harness.engine.rememberLaunchSlot({ agentId: "slow", provider: "antigravity", background: false });
    try {
      const raced = await Promise.race([
        pending.then(() => "done" as const),
        new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 500)),
      ]);
      assert.equal(raced, "done");
    } finally {
      release();
    }
    const started = Date.now();
    let recorded = false;
    while (Date.now() - started < 500) {
      try {
        recorded = (await readState(harness)).agentLaunchSlots.slow === 2;
      } catch {
        recorded = false;
      }
      if (recorded) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(recorded, true);
  });
});

describe("r1 regressions", () => {
  test("redacts bearer headers and json secrets from notes, logs, and state", async () => {
    const harness = await openHarness();
    const message = 'Authorization: Bearer DUMMY_AUTH {"access_token":"DUMMY_ACCESS","refresh_token":"DUMMY_REFRESH","id_token":"DUMMY_ID","token":"DUMMY_TOKEN","secret":"DUMMY_SECRET"}';
    await harness.engine.handleTurn(turn(architect(), { kind: "failed", error: { message } }), harness.client);
    const stateText = await readFile(harness.statePath, "utf8");
    const blob = dumped(harness, stateText);
    for (const secret of ["DUMMY_AUTH", "DUMMY_ACCESS", "DUMMY_REFRESH", "DUMMY_ID", "DUMMY_TOKEN", "DUMMY_SECRET"]) {
      assert.equal(blob.includes(secret), false, secret);
    }
    assert.equal(harness.notes.length, 1);
    assertBeep(beeps(harness)[0]);
    assert.equal(aswapCalls(harness, "switch").length, 0);
  });

  test("excludes inspector and xiaoqing prompts that mention the architect", async () => {
    const harness = await openHarness();
    const inspector = await harness.engine.assignRole({
      provider: "antigravity",
      systemPrompt: "你是「检查员 · Neon」，只做只读复核，向架构师 · Neon 回报。",
    });
    const xiaoqing = await harness.engine.assignRole({
      provider: "antigravity",
      systemPrompt: "你是小青，负责执行。完成后交由「架构师 · Neon」验收。",
    });
    const kept = await harness.engine.assignRole({
      provider: "antigravity",
      systemPrompt: architectPrompt,
    });
    assert.equal(inspector?.neonFailoverRole, "excluded");
    assert.equal(xiaoqing?.neonFailoverRole, "excluded");
    assert.equal(kept?.neonFailoverRole, "architect");
    await harness.engine.handleTurn(turn(architect("inspector", inspector ?? {}), quotaFailed(), "turn-i"), harness.client);
    await harness.engine.handleTurn(turn(architect("xiaoqing", xiaoqing ?? {}), quotaFailed(), "turn-q"), harness.client);
    assert.equal(aswapCalls(harness).length, 0);
    assert.equal(harness.agents.reloadCalls, 0);
    assert.equal(harness.agents.sends.length, 0);
    assert.equal(beeps(harness).length, 0);
  });

  test("multiline warnings alert or switch, and a middle citation does not", async () => {
    const location = await openHarness();
    location.agents.timeline = [{
      turnId: "turn-1",
      itemType: "assistant_message",
      text: "⚠ FAILED_PRECONDITION (code 400):\nUser location is not supported for the API use.",
    }];
    await location.engine.handleTurn(turn(architect(), { kind: "completed" }), location.client);
    assert.equal(aswapCalls(location).length, 0);
    assert.equal(location.notes[0]?.title, "架构师地区限制");
    assertBeep(beeps(location)[0]);

    const quota = await openHarness();
    quota.agents.timeline = [{
      turnId: "turn-1",
      itemType: "assistant_message",
      text: "⚠ RESOURCE_EXHAUSTED: usage limit reached.\nResets in 1h",
    }];
    await quota.engine.handleTurn(turn(architect(), { kind: "completed" }), quota.client);
    assert.equal(aswapCalls(quota, "switch").length, 1);
    assert.equal(beeps(quota).length, 0);
    assert.equal((await readState(quota)).slots["2"]?.limitedUntil, "2026-12-20T01:00:00.000Z");

    const cited = await openHarness();
    cited.agents.timeline = [{
      turnId: "turn-1",
      itemType: "assistant_message",
      text: "正文中间段落引用 ⚠ usage limit。\n\n正常回复，本轮已经完成。",
    }];
    await cited.engine.handleTurn(turn(architect(), { kind: "completed" }), cited.client);
    assert.equal(aswapCalls(cited).length, 0);
    assert.equal(cited.notes.length, 0);
    assert.equal(beeps(cited).length, 0);
  });

  test("refresh null or errors alert and do not reload", async () => {
    const missing = await openHarness();
    missing.agents.nullOnRefresh.add(1);
    await missing.engine.handleTurn(turn(architect(), quotaFailed()), missing.client);
    assert.equal(aswapCalls(missing).length, 0);
    assert.equal(missing.agents.reloadCalls, 0);
    assert.match(missing.notes[0]?.body ?? "", /无法确认会话状态/);
    assert.equal((missing.notes[0]?.body ?? "").includes("已切换"), false);
    assertBeep(beeps(missing)[0]);

    const before = await openHarness();
    before.agents.throwOnRefresh.add(1);
    await before.engine.handleTurn(turn(architect(), quotaFailed()), before.client);
    assert.equal(aswapCalls(before).length, 0);
    assert.equal(before.agents.reloadCalls, 0);
    assert.match(before.notes[0]?.body ?? "", /无法确认会话状态/);
    assertBeep(beeps(before)[0]);

    const after = await openHarness();
    after.agents.throwOnRefresh.add(2);
    await after.engine.handleTurn(turn(architect(), quotaFailed()), after.client);
    assert.equal(aswapCalls(after, "switch").length, 1);
    assert.equal(after.agents.reloadCalls, 0);
    assert.equal(after.agents.sends.length, 0);
    assert.match(after.notes[0]?.body ?? "", /已切换到槽位 1/);
    assert.match(after.notes[0]?.body ?? "", /无法确认会话状态/);
    assert.match(after.notes[0]?.body ?? "", /手动回复继续/);
    assertBeep(beeps(after)[0]);
  });

  test("omitted maxRetries stops on the third reload_continue", async () => {
    const harness = await openHarness();
    await writeFile(harness.rulesPath, JSON.stringify({
      version: 1,
      alertDedupSeconds: 60,
      rules: [{
        id: "retry_net",
        enabled: true,
        description: "网络抖动原地重试",
        match: { sourceKinds: ["failed"], anyPatterns: ["NET_BLIP"], caseInsensitive: true },
        action: "reload_continue",
        continuePrompt: "continue",
        notificationTitle: "重试已用尽",
        notificationBody: "原地重试达到上限。",
      }],
    }, null, 2));
    const blip: TurnOutcome = { kind: "failed", error: { message: "NET_BLIP" } };
    await harness.engine.handleTurn(turn(architect(), blip, "turn-1"), harness.client);
    await harness.engine.handleTurn(turn(architect(), blip, "turn-2"), harness.client);
    assert.equal(harness.agents.reloadCalls, 2);
    assert.equal(harness.agents.sends.length, 2);
    assert.equal(beeps(harness).length, 0);
    await harness.engine.handleTurn(turn(architect(), blip, "turn-3"), harness.client);
    assert.equal(harness.agents.reloadCalls, 2);
    assert.equal(harness.notes.at(-1)?.title, "重试已用尽");
    assertBeep(beeps(harness)[0]);

    const none = await openHarness();
    await writeFile(none.rulesPath, JSON.stringify({
      version: 1,
      alertDedupSeconds: 60,
      rules: [{
        id: "retry_none",
        enabled: true,
        description: "不重试",
        match: { sourceKinds: ["failed"], anyPatterns: ["NET_BLIP"], caseInsensitive: true },
        action: "reload_continue",
        maxRetries: 0,
        notificationTitle: "直接告警",
        notificationBody: "配置为不重试。",
      }],
    }, null, 2));
    await none.engine.handleTurn(turn(architect(), blip, "turn-1"), none.client);
    assert.equal(none.agents.reloadCalls, 0);
    assert.equal(none.agents.sends.length, 0);
    assert.equal(none.notes[0]?.title, "直接告警");
    assertBeep(beeps(none)[0]);
  });

  test("cools the exhausted 5h window instead of the weekly reset", async () => {
    const far = parseSlotList(JSON.stringify({
      activeAccountNumber: 1,
      accounts: [{ number: 1, usage: { weekly: { resetsAt: "2026-12-26T00:00:00.000Z" } } }],
    }), T0);
    assert.equal(far.accounts[0]?.usageResetsAt, null);
    const soon = parseSlotList(JSON.stringify({
      activeAccountNumber: 1,
      accounts: [{ number: 1, usage: { "5h": { resetsAt: "2026-12-20T04:00:00.000Z" } } }],
    }), T0);
    assert.equal(soon.accounts[0]?.usageResetsAt, "2026-12-20T04:00:00.000Z");

    const harness = await openHarness();
    harness.world.accounts = [
      { number: 1 },
      {
        number: 2,
        usage: {
          "5h": { remainingPct: 0, resetsAt: "2026-12-20T04:00:00.000Z" },
          weekly: { remainingPct: 50, resetsAt: "2026-12-26T00:00:00.000Z" },
        },
      },
    ];
    await harness.engine.handleTurn(turn(
      architect(),
      { kind: "failed", error: { message: "usage limit reached" } },
    ), harness.client);
    assert.equal((await readState(harness)).slots["2"]?.limitedUntil, "2026-12-20T04:00:00.000Z");
  });

  test("init writes rules, and notification bodies stop at 500 characters", async () => {
    const harness = await openHarness();
    await harness.engine.init();
    const doc = await readRules(harness);
    assert.deepEqual(doc.rules.map((rule) => rule.id), builtinRules().rules.map((rule) => rule.id));
    await writeFile(harness.rulesPath, JSON.stringify({
      version: 1,
      rules: [{
        id: "long_alert",
        enabled: true,
        description: "长通知",
        match: { sourceKinds: ["failed"], anyPatterns: ["LONG_BODY"] },
        action: "alert_user",
        notificationTitle: "长通知",
        notificationBody: "长".repeat(800),
      }],
    }, null, 2));
    await utimes(harness.rulesPath, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
    await harness.engine.handleTurn(turn(architect(), { kind: "failed", error: { message: "LONG_BODY" } }), harness.client);
    assert.equal(harness.notes[0]?.body.length, 500);
  });

  test("samples a concurrent open outside the switch lock", async () => {
    const harness = await openHarness({ launchSlotTimeoutMs: 200 });
    let releaseSwitch: () => void = () => {};
    harness.world.holdSwitch = new Promise<void>((resolve) => { releaseSwitch = resolve; });
    const turnA = harness.engine.handleTurn(turn(architect("agent-a"), quotaFailed(), "turn-a"), harness.client);
    try {
      const started = Date.now();
      while (aswapCalls(harness, "switch").length === 0) {
        if (Date.now() - started > 1000) throw new Error("switch did not start");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const openB = harness.engine.rememberLaunchSlot({
        agentId: "agent-b",
        provider: "antigravity",
        background: false,
        purpose: "interactive",
        reason: "create",
      });
      const raced = await Promise.race([
        openB.then(() => "done" as const),
        new Promise<"slow">((resolve) => setTimeout(() => resolve("slow"), 1000)),
      ]);
      assert.equal(raced, "done");
    } finally {
      releaseSwitch();
    }
    await turnA;
    let slotB: number | undefined;
    const waited = Date.now();
    while (Date.now() - waited < 1000) {
      slotB = (await readState(harness)).agentLaunchSlots["agent-b"];
      if (slotB === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const afterOpen = await readState(harness);
    assert.equal(afterOpen.agentLaunchSlots["agent-a"], 1);
    assert.equal(afterOpen.agentLaunchSlots["agent-b"], 2);
    assert.equal(afterOpen.lastKnownActiveSlot, 1);
    assert.equal(afterOpen.slots["1"], undefined);

    await harness.engine.handleTurn(turn(architect("agent-b"), quotaFailed(), "turn-b"), harness.client);
    assert.equal(aswapCalls(harness, "switch").length, 1);
    const state = await readState(harness);
    assert.equal(state.slots["1"], undefined);
    assert.ok(state.slots["2"]);
    assert.equal(harness.agents.sends.length, 2);
    assert.equal(beeps(harness).length, 0);
  });

  test("ignores history opens and keeps a slot newer than the sample", async () => {
    const harness = await openHarness();
    await harness.engine.rememberLaunchSlot({
      agentId: "agent-1",
      provider: "antigravity",
      background: false,
      purpose: "interactive",
      reason: "create",
    });
    assert.equal((await readState(harness)).agentLaunchSlots["agent-1"], 2);
    const lists = aswapCalls(harness, "list").length;
    harness.world.active = 1;
    await harness.engine.rememberLaunchSlot({
      agentId: "agent-1",
      provider: "antigravity",
      background: false,
      purpose: "history",
      reason: "resume",
    });
    assert.equal(aswapCalls(harness, "list").length, lists);
    assert.equal((await readState(harness)).agentLaunchSlots["agent-1"], 2);
    await harness.engine.rememberLaunchSlot({
      agentId: "agent-1",
      provider: "antigravity",
      background: false,
      purpose: "interactive",
      reason: "resume",
    });
    assert.equal((await readState(harness)).agentLaunchSlots["agent-1"], 1);

    await writeFile(harness.statePath, JSON.stringify({
      ...emptyLike(),
      lastKnownActiveSlot: 1,
      agentLaunchSlots: { "agent-1": 1 },
      pendingSwitchVerify: {
        "agent-1": { targetSlot: 1, switchedAt: "2026-12-20T00:02:00.000Z", fromTurnId: "turn-x" },
      },
    }, null, 2));
    harness.world.active = 2;
    await harness.engine.rememberLaunchSlot({
      agentId: "agent-1",
      provider: "antigravity",
      background: false,
      purpose: "interactive",
      reason: "resume",
    });
    const state = await readState(harness);
    assert.equal(state.agentLaunchSlots["agent-1"], 1);
    assert.equal(state.lastKnownActiveSlot, 1);
  });

  test("reload_continue stores the slot active after reload", async () => {
    const harness = await openHarness();
    await writeFile(harness.rulesPath, JSON.stringify({
      version: 1,
      alertDedupSeconds: 60,
      rules: [
        {
          id: "retry_net",
          enabled: true,
          description: "网络抖动原地重试",
          match: { sourceKinds: ["failed"], anyPatterns: ["NET_BLIP"], caseInsensitive: true },
          action: "reload_continue",
          maxRetries: 2,
          continuePrompt: "continue",
        },
        {
          id: "quota_limit_failover",
          enabled: true,
          description: "限额",
          match: { sourceKinds: ["failed"], anyPatterns: ["usage limit"], caseInsensitive: true },
          action: "failover_aswap_reload_continue",
          cooldownMinutes: 300,
          continuePrompt: "槽位 {{slot}}",
        },
      ],
    }, null, 2));
    await writeFile(harness.statePath, JSON.stringify({
      ...emptyLike(),
      lastKnownActiveSlot: 2,
      agentLaunchSlots: { "agent-1": 2 },
    }, null, 2));
    harness.agents.onReload = () => {
      harness.world.active = 1;
    };
    await harness.engine.handleTurn(turn(architect(), { kind: "failed", error: { message: "NET_BLIP" } }, "turn-1"), harness.client);
    const reloaded = await readState(harness);
    assert.equal(reloaded.agentLaunchSlots["agent-1"], 1);
    assert.equal(reloaded.lastKnownActiveSlot, 1);
    assert.equal(harness.agents.sends[0]?.text, "continue");
    harness.agents.onReload = null;
    await harness.engine.handleTurn(turn(
      architect(),
      { kind: "failed", error: { message: "usage limit reached" } },
      "turn-2",
    ), harness.client);
    assert.equal(aswapCalls(harness, "switch")[0]?.args[1], "2");
    const state = await readState(harness);
    assert.ok(state.slots["1"]);
    assert.equal(state.slots["2"], undefined);
    assert.equal(harness.agents.sends[1]?.text, "槽位 2");
  });
});

describe("r2 regressions", () => {
  test("redacts mixed, pretty, and escaped json secrets end to end", async () => {
    const samples = [
      '{"Authorization":"Bearer DUMMY_AUTH", "refresh_token":"DUMMY_REFRESH"}',
      '{\n  "Authorization": "Bearer DUMMY_AUTH",\n  "access_token": "DUMMY_ACCESS"\n}',
      '{"raw":"{\\"Authorization\\":\\"Bearer DUMMY_AUTH\\",\\"access_token\\":\\"DUMMY_ACCESS\\",\\"refresh_token\\":\\"DUMMY_REFRESH\\"}"}',
    ];
    for (const sample of samples) {
      const redacted = redactSecrets(sample);
      assert.equal(redacted.includes("DUMMY_AUTH"), false);
      assert.equal(redacted.includes("DUMMY_ACCESS"), false);
      assert.equal(redacted.includes("DUMMY_REFRESH"), false);
    }
    const harness = await openHarness();
    for (let index = 0; index < samples.length; index += 1) {
      const message = samples[index] ?? "";
      await harness.engine.handleTurn(turn(
        architect(`agent-${index + 1}`),
        { kind: "failed", error: { message } },
        `turn-${index + 1}`,
      ), harness.client);
    }
    const stateText = await readFile(harness.statePath, "utf8");
    const blob = dumped(harness, stateText);
    assert.equal(blob.includes("DUMMY_AUTH"), false);
    assert.equal(blob.includes("DUMMY_ACCESS"), false);
    assert.equal(blob.includes("DUMMY_REFRESH"), false);
    assert.equal(harness.notes.length, 3);
    assert.equal(beeps(harness).length, 3);
  });

  test("a single newline before a multiline warning alerts or switches", async () => {
    const locationLf = "正常正文。\n⚠ FAILED_PRECONDITION (code 400):\nUser location is not supported for the API use.";
    const location = await openHarness();
    location.agents.timeline = [{ turnId: "turn-1", itemType: "assistant_message", text: locationLf }];
    await location.engine.handleTurn(turn(architect("loc-lf"), { kind: "completed" }), location.client);
    assert.equal(aswapCalls(location).length, 0);
    assert.equal(location.notes[0]?.title, "架构师地区限制");
    assertBeep(beeps(location)[0]);

    const locationCr = await openHarness();
    locationCr.agents.timeline = [{
      turnId: "turn-1",
      itemType: "assistant_message",
      text: locationLf.replace(/\n/g, "\r\n"),
    }];
    await locationCr.engine.handleTurn(turn(architect("loc-cr"), { kind: "completed" }), locationCr.client);
    assert.equal(aswapCalls(locationCr).length, 0);
    assert.equal(locationCr.notes[0]?.title, "架构师地区限制");
    assertBeep(beeps(locationCr)[0]);

    const quota = await openHarness();
    const warning = "正常正文。\n⚠ RESOURCE_EXHAUSTED\nResets in 1h";
    quota.agents.timeline = [{ turnId: "turn-1", itemType: "assistant_message", text: warning }];
    await quota.engine.handleTurn(turn(architect(), { kind: "completed" }, "turn-1"), quota.client);
    assert.equal(aswapCalls(quota, "switch").length, 1);
    assert.equal(quota.agents.reloadCalls, 1);
    assert.equal(quota.agents.sends.length, 1);
    assert.equal(beeps(quota).length, 0);
    assert.equal((await readState(quota)).slots["2"]?.limitedUntil, "2026-12-20T01:00:00.000Z");

    quota.now = T0 + 5000;
    quota.agents.timeline = [{ turnId: "turn-2", itemType: "assistant_message", text: warning }];
    await quota.engine.handleTurn(turn(architect(), { kind: "completed" }, "turn-2"), quota.client);
    assert.equal(aswapCalls(quota, "switch").length, 1);
    const cooled = await readState(quota);
    assert.ok(cooled.slots["1"]);
    assert.ok(cooled.slots["2"]);
    assertBeep(beeps(quota)[0]);

    const quiet = await openHarness();
    quiet.agents.timeline = [
      {
        turnId: "turn-1",
        itemType: "assistant_message",
        text: "文中提到 ⚠ 符号，然后正常结束。",
      },
      {
        turnId: "turn-1",
        itemType: "assistant_message",
        text: "前面段落出现 ⚠ FAILED_PRECONDITION。\n\n正常回复，本轮已经完成。",
      },
    ];
    await quiet.engine.handleTurn(turn(architect("quiet"), { kind: "completed" }), quiet.client);
    assert.equal(aswapCalls(quiet).length, 0);
    assert.equal(quiet.notes.length, 0);
    assert.equal(beeps(quiet).length, 0);
  });

  test("reload_continue without continuePrompt does not claim a slot switch", async () => {
    const harness = await openHarness();
    await writeFile(harness.rulesPath, JSON.stringify({
      version: 1,
      alertDedupSeconds: 60,
      rules: [{
        id: "retry_net",
        enabled: true,
        description: "网络抖动原地重试",
        match: { sourceKinds: ["failed"], anyPatterns: ["NET_BLIP"] },
        action: "reload_continue",
        maxRetries: 2,
      }],
    }, null, 2));
    await harness.engine.handleTurn(turn(
      architect(),
      { kind: "failed", error: { message: "NET_BLIP" } },
    ), harness.client);
    assert.equal(harness.agents.sends[0]?.text, DEFAULT_RELOAD_CONTINUE_PROMPT);
    assert.equal((harness.agents.sends[0]?.text ?? "").includes("已自动切换至备用账号"), false);
  });
});

function emptyLike(): FailoverState {
  return {
    lastKnownActiveSlot: null,
    slots: {},
    agentLaunchSlots: {},
    pendingSwitchVerify: {},
    ruleRetries: {},
    recentAlerts: {},
  };
}

describe("r3 regressions", () => {
  test("redacts nested escaped json and bare key=value secrets", () => {
    const wrap = (raw: string) => JSON.stringify({ raw });
    const samples = [
      wrap('{"access_token":\n"R3_ACCESS_X"}'),
      wrap(wrap(JSON.stringify({ refresh_token: "R3_REFRESH_X" }))),
      "refresh_token=sR3_BARE_X",
      "access_token=abcSecret",
      "{\"code\":\"E42\",\"msg\":\"ok\"}",
    ];
    const redacted = samples.map((sample) => redactSecrets(sample));
    assert.equal(redacted.some((text) => text.includes("R3_ACCESS_X")), false);
    assert.equal(redacted.some((text) => text.includes("R3_REFRESH_X")), false);
    assert.equal(redacted.some((text) => text.includes("sR3_BARE_X")), false);
    assert.equal(redacted.some((text) => text.includes("abcSecret")), false);
    assert.equal(redacted[4], "{\"code\":\"E42\",\"msg\":\"ok\"}");
    assert.equal(redactSecrets("Authorization: Bearer abc123"), "Authorization: Bearer [redacted]");
  });

  test("nested escaped json leaks nothing through notification or state", async () => {
    const wrap = (raw: string) => JSON.stringify({ raw });
    const samples = [
      wrap('{"access_token":\n"R3_ACCESS_X"}'),
      wrap(wrap(JSON.stringify({ refresh_token: "R3_REFRESH_X" }))),
      "refresh_token=sR3_BARE_X",
    ];
    const harness = await openHarness();
    for (let index = 0; index < samples.length; index += 1) {
      await harness.engine.handleTurn(turn(
        architect(`nested-${index + 1}`),
        { kind: "failed", error: { message: samples[index] ?? "" } },
        `turn-${index + 1}`,
      ), harness.client);
    }
    const stateText = await readFile(harness.statePath, "utf8");
    const blob = dumped(harness, stateText);
    assert.equal(blob.includes("R3_ACCESS_X"), false);
    assert.equal(blob.includes("R3_REFRESH_X"), false);
    assert.equal(blob.includes("sR3_BARE_X"), false);
    assert.equal(harness.notes.length, 3);
    assert.equal(beeps(harness).length, 3);
  });

  test("warnings with more than four continuation lines are extracted", async () => {
    const longLocation = "正文\n⚠ FAILED_PRECONDITION (code 400):\nline 1\nline 2\nline 3\nline 4\nline 5\nUser location is not supported";
    const location = await openHarness();
    location.agents.timeline = [{ turnId: "turn-1", itemType: "assistant_message", text: longLocation }];
    await location.engine.handleTurn(turn(architect("long-loc"), { kind: "completed" }, "turn-1"), location.client);
    assert.equal(aswapCalls(location).length, 0);
    assert.equal(location.notes[0]?.title, "架构师地区限制");
    assertBeep(beeps(location)[0]);

    const longQuota = "正文\n⚠ RESOURCE_EXHAUSTED\ncode: 429\nservice: API\nstatus: blocked\nrequest: 42\nResets in 1h";
    const quota = await openHarness();
    quota.agents.timeline = [{ turnId: "turn-1", itemType: "assistant_message", text: longQuota }];
    await quota.engine.handleTurn(turn(architect(), { kind: "completed" }, "turn-1"), quota.client);
    assert.equal(aswapCalls(quota, "switch").length, 1);
    assert.equal(quota.agents.reloadCalls, 1);
    assert.equal(quota.agents.sends.length, 1);
    assert.equal(beeps(quota).length, 0);

    quota.now = T0 + 5000;
    quota.agents.timeline = [{ turnId: "turn-2", itemType: "assistant_message", text: longQuota.replace(/\n/g, "\r\n") }];
    await quota.engine.handleTurn(turn(architect(), { kind: "completed" }, "turn-2"), quota.client);
    assert.equal(aswapCalls(quota, "switch").length, 1);
    const cooled = await readState(quota);
    assert.ok(cooled.slots["1"]);
    assert.ok(cooled.slots["2"]);
    assertBeep(beeps(quota)[0]);
  });
});

describe("r4 regressions", () => {
  test("redacts nested json when prefixed with error code or warning text", async () => {
    const wrap = (raw: string) => JSON.stringify({ raw });
    const nested = wrap('{"access_token":\n"R3_ACCESS_X"}');
    const double = wrap(wrap(JSON.stringify({ refresh_token: "R3_REFRESH_X" })));
    assert.equal(redactSecrets(`E42: ${nested}`).includes("R3_ACCESS_X"), false);
    assert.equal(redactSecrets(`E42: ${JSON.stringify({ password: "foo\"R4_SUFFIX" })}`).includes("R4_SUFFIX"), false);
    assert.equal(redactSecrets(`正文\n⚠ ${nested}`).includes("R3_ACCESS_X"), false);

    const harness = await openHarness();
    await harness.engine.handleTurn(turn(
      architect("mixed-1"),
      { kind: "failed", error: { code: "E42", message: nested } },
      "turn-1",
    ), harness.client);
    await harness.engine.handleTurn(turn(
      architect("mixed-2"),
      { kind: "failed", error: { code: "E42", message: double } },
      "turn-2",
    ), harness.client);
    harness.agents.timeline = [{
      turnId: "turn-3",
      itemType: "assistant_message",
      text: `正文\n⚠ ${nested}`,
    }];
    await harness.engine.handleTurn(turn(
      architect("mixed-3"),
      { kind: "completed" },
      "turn-3",
    ), harness.client);
    const stateText = await readFile(harness.statePath, "utf8");
    const blob = dumped(harness, stateText);
    assert.equal(blob.includes("R3_ACCESS_X"), false);
    assert.equal(blob.includes("R3_REFRESH_X"), false);
    assert.equal(harness.notes.length, 3);
    assert.equal(beeps(harness).length, 3);
  });

  test("long warning keywords beyond the old 8000 char boundary still match rules", async () => {
    const filler = ("x".repeat(79) + "\n").repeat(100);
    const longQuota = `正文\n⚠ error\n${filler}RESOURCE_EXHAUSTED`;
    const quota = await openHarness();
    quota.agents.timeline = [{ turnId: "turn-1", itemType: "assistant_message", text: longQuota }];
    await quota.engine.handleTurn(turn(architect(), { kind: "completed" }, "turn-1"), quota.client);
    assert.equal(aswapCalls(quota, "switch").length, 1);
    assert.equal(quota.agents.reloadCalls, 1);
    assert.equal(quota.agents.sends.length, 1);
    assert.equal(beeps(quota).length, 0);

    const longLocation = `正文\n⚠ error\n${filler}User location is not supported`;
    const location = await openHarness();
    location.agents.timeline = [{ turnId: "turn-1", itemType: "assistant_message", text: longLocation }];
    await location.engine.handleTurn(turn(architect("long-loc-8k"), { kind: "completed" }, "turn-1"), location.client);
    assert.equal(aswapCalls(location).length, 0);
    assert.equal(location.notes[0]?.title, "架构师地区限制");
    assertBeep(beeps(location)[0]);

    const shortQuota = "正文\n⚠ RESOURCE_EXHAUSTED\nResets in 1h";
    const repeat = await openHarness();
    repeat.agents.timeline = [{ turnId: "turn-1", itemType: "assistant_message", text: shortQuota }];
    await repeat.engine.handleTurn(turn(architect(), { kind: "completed" }, "turn-1"), repeat.client);
    assert.equal(aswapCalls(repeat, "switch").length, 1);
    repeat.now = T0 + 5000;
    repeat.agents.timeline = [{ turnId: "turn-2", itemType: "assistant_message", text: longQuota }];
    await repeat.engine.handleTurn(turn(architect(), { kind: "completed" }, "turn-2"), repeat.client);
    assert.equal(aswapCalls(repeat, "switch").length, 1);
    const cooled = await readState(repeat);
    assert.ok(cooled.slots["1"]);
    assert.ok(cooled.slots["2"]);
    assertBeep(beeps(repeat)[0]);
    assert.equal(repeat.notes.at(-1)?.title, "架构师账号限额");
    assert.match(repeat.notes.at(-1)?.body ?? "", /最早恢复/);
  });
});

describe("r5 regressions", () => {
  test("redacts double-serialized json strings, camelCase keys, and auth schemes", () => {
    const double = JSON.stringify(JSON.stringify({ code: "E42", password: "x\"R5_TAIL" }));
    const redacted = redactSecrets(double);
    assert.equal(redacted.includes("R5_TAIL"), false);
    assert.equal(redacted.includes("E42"), true);
    assert.equal(redactSecrets(JSON.stringify(JSON.stringify("{\"access_token\":\n\"R5_TOK\"}"))).includes("R5_TOK"), false);
    const camel = redactSecrets(JSON.stringify({ accessToken: "R5_VALUE", refreshToken: "R5_TOK", client_secret: "R5_HEAD" }));
    assert.equal(camel.includes("R5_VALUE"), false);
    assert.equal(camel.includes("R5_TOK"), false);
    assert.equal(camel.includes("R5_HEAD"), false);
    assert.equal(redactSecrets("Authorization: Bearer \"R5_VALUE\"").includes("R5_VALUE"), false);
    assert.equal(redactSecrets("Authorization: Basic X0Rlc3RfQ3JlZA==").includes("X0Rlc3RfQ3JlZA=="), false);
  });

  test("double-serialized secrets do not leak through engine notifications", async () => {
    const double = JSON.stringify(JSON.stringify({ code: "E42", password: "x\"R5_TAIL" }));
    const harness = await openHarness();
    await harness.engine.handleTurn(turn(
      architect("r5-leak-1"),
      { kind: "failed", error: { code: "ERR", message: double } },
      "turn-1",
    ), harness.client);
    harness.agents.timeline = [{
      turnId: "turn-2",
      itemType: "assistant_message",
      text: `正文\n⚠ ${double}`,
    }];
    await harness.engine.handleTurn(turn(
      architect("r5-leak-2"),
      { kind: "completed" },
      "turn-2",
    ), harness.client);
    const stateText = await readFile(harness.statePath, "utf8");
    const blob = dumped(harness, stateText);
    assert.equal(blob.includes("R5_TAIL"), false);
    assert.equal(harness.notes.length, 2);
  });

  test("multiline warning containing a formatted blank line is extracted", async () => {
    const jsonQuota = ["正文", "⚠ {", "", "\"code\":\"RESOURCE_EXHAUSTED\"", "}"].join("\n");
    const quota = await openHarness();
    quota.agents.timeline = [{ turnId: "turn-1", itemType: "assistant_message", text: jsonQuota }];
    await quota.engine.handleTurn(turn(architect(), { kind: "completed" }, "turn-1"), quota.client);
    assert.equal(aswapCalls(quota, "switch").length, 1);
    assert.equal(quota.agents.reloadCalls, 1);
    assert.equal(quota.agents.sends.length, 1);
    assert.equal(beeps(quota).length, 0);

    const jsonLocation = ["正文", "⚠ {", "", "\"code\":\"FAILED_PRECONDITION\"", "}"].join("\n");
    const location = await openHarness();
    location.agents.timeline = [{ turnId: "turn-1", itemType: "assistant_message", text: jsonLocation.replace(/\n/g, "\r\n") }];
    await location.engine.handleTurn(turn(architect("r5-loc"), { kind: "completed" }, "turn-1"), location.client);
    assert.equal(aswapCalls(location).length, 0);
    assert.equal(location.notes[0]?.title, "架构师地区限制");
    assertBeep(beeps(location)[0]);

    const longFiller = ("x".repeat(79) + "\n").repeat(100);
    const longJsonQuota = `正文\n⚠ {\n\n"code":"RESOURCE_EXHAUSTED"\n${longFiller}}`;
    const repeat = await openHarness();
    const shortQuota = "正文\n⚠ RESOURCE_EXHAUSTED\nResets in 1h";
    repeat.agents.timeline = [{ turnId: "turn-1", itemType: "assistant_message", text: shortQuota }];
    await repeat.engine.handleTurn(turn(architect(), { kind: "completed" }, "turn-1"), repeat.client);
    assert.equal(aswapCalls(repeat, "switch").length, 1);
    repeat.now = T0 + 5000;
    repeat.agents.timeline = [{ turnId: "turn-2", itemType: "assistant_message", text: longJsonQuota }];
    await repeat.engine.handleTurn(turn(architect(), { kind: "completed" }, "turn-2"), repeat.client);
    assert.equal(aswapCalls(repeat, "switch").length, 1);
    const cooled = await readState(repeat);
    assert.ok(cooled.slots["1"]);
    assert.ok(cooled.slots["2"]);
    assertBeep(beeps(repeat)[0]);
  });
});

describe("r6 regressions", () => {
  test("redacts prefixed multi-layer serialized json and auth/cookie headers", async () => {
    const s = JSON.stringify(JSON.stringify("{\"access_token\":\n\"R5_TOK\"}"));
    const s2 = JSON.stringify(s);
    const samples = [
      s,
      `E42: ${s}`,
      `⚠ ${s}`,
      `E42: ${s2}`,
      "Bearer R6_CANARY",
      "Cookie: session=R6_COOKIE; other=R6_COOKIE2",
      "Authorization: Basic X0Rlc3RfQ3JlZA==",
      JSON.stringify(JSON.stringify({ credentials: ["R6_CRED1", "R6_CRED2"] })),
    ];
    const harness = await openHarness();
    for (let index = 0; index < samples.length; index += 1) {
      await harness.engine.handleTurn(turn(
        architect(`r6-leak-${index + 1}`),
        { kind: "failed", error: { code: "E42", message: samples[index] ?? "" } },
        `turn-${index + 1}`,
      ), harness.client);
    }
    const stateText = await readFile(harness.statePath, "utf8");
    const blob = dumped(harness, stateText);
    for (const needle of ["R5_TOK", "R6_CANARY", "R6_COOKIE", "R6_COOKIE2", "X0Rlc3RfQ3JlZA==", "R6_CRED1", "R6_CRED2"]) {
      assert.equal(blob.includes(needle), false, `leaked ${needle}`);
    }
    assert.equal(harness.notes.length, samples.length);
  });

  test("normal english paragraphs after a warning block do not trigger alerts or switches", async () => {
    const cases = [
      "正文\n⚠ RESOURCE_EXHAUSTED\n\nSummary: All checks passed.",
      "正文\n⚠ {\n\n\"code\":\"RESOURCE_EXHAUSTED\"\n}\n\nNote: this was only an example. No action needed.",
      "正文\n⚠ FAILED_PRECONDITION\n\nNext steps: Please read the guide.",
    ];
    for (let index = 0; index < cases.length; index += 1) {
      const harness = await openHarness();
      harness.agents.timeline = [{ turnId: "turn-1", itemType: "assistant_message", text: cases[index] ?? "" }];
      await harness.engine.handleTurn(turn(architect(`r6-neg-${index + 1}`), { kind: "completed" }, "turn-1"), harness.client);
      assert.equal(aswapCalls(harness).length, 0);
      assert.equal(harness.agents.reloadCalls, 0);
      assert.equal(harness.agents.sends.length, 0);
      assert.equal(harness.notes.length, 0);
      assert.equal(beeps(harness).length, 0);
    }
  });
});

describe("r7 regressions", () => {
  test("redacts deeply wrapped json, container assignments, and escaped bearer", async () => {
    const j = JSON.stringify;
    const wrap = (raw: string) => j({ raw });
    const d = j(j({ credentials: ["R7_A"] }));
    const samples = [
      wrap(wrap(d)),
      `E42: ${wrap(wrap(d))}`,
      j({ a: { b: { c: { d: { e: j(j("{\"access_token\":\n\"R5_TOK\"}")) } } } } }),
      "credentials: [\"R7_A\"]",
      "credentials=[{\"name\":\"R7_A\"}]",
      "Bearer \\\"R7_A\\\"",
    ];
    const harness = await openHarness();
    for (let index = 0; index < samples.length; index += 1) {
      await harness.engine.handleTurn(turn(
        architect(`r7-leak-${index + 1}`),
        { kind: "failed", error: { code: "E42", message: samples[index] ?? "" } },
        `turn-${index + 1}`,
      ), harness.client);
    }
    const stateText = await readFile(harness.statePath, "utf8");
    const blob = dumped(harness, stateText);
    assert.equal(blob.includes("R7_A"), false);
    assert.equal(blob.includes("R5_TOK"), false);
    assert.equal(harness.notes.length, samples.length);
  });

  test("status/details/internal normal paragraphs after warnings do not trigger", async () => {
    const cases = [
      "正文\n⚠ RESOURCE_EXHAUSTED\n\nStatus: All checks passed.",
      "正文\n⚠ {\n\n\"code\":\"RESOURCE_EXHAUSTED\"\n}\n\nDetails: This was only an example. No action needed.",
      "正文\n⚠ FAILED_PRECONDITION\n\nInternal documentation is now up to date.",
      "正文\n⚠ RESOURCE_EXHAUSTED\n\nInternal documentation is now up to date.",
    ];
    for (let index = 0; index < cases.length; index += 1) {
      const harness = await openHarness();
      harness.agents.timeline = [{ turnId: "turn-1", itemType: "assistant_message", text: cases[index] ?? "" }];
      await harness.engine.handleTurn(turn(architect(`r7-neg-${index + 1}`), { kind: "completed" }, "turn-1"), harness.client);
      assert.equal(aswapCalls(harness).length, 0);
      assert.equal(harness.agents.reloadCalls, 0);
      assert.equal(harness.agents.sends.length, 0);
      assert.equal(harness.notes.length, 0);
      assert.equal(beeps(harness).length, 0);
    }
  });
});
