import type { AccountSnapshot, CommandRunner, SlotList, SoundConfig } from "./types.js";

const SECRET_KEYS = new Set([
  "email",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "credential",
  "credentials",
  "password",
  "secret",
  "authorization",
]);

export const DEFAULT_SOUND = { count: 3, frequencyHz: 1046, durationMs: 650, gapMs: 260 };

export class AswapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AswapError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripSecrets(item));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEYS.has(key.toLowerCase())) continue;
    out[key] = stripSecrets(child);
  }
  return out;
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

const USAGE_HORIZON_MS = 24 * 60 * 60 * 1000;

function windowExhausted(window: Record<string, unknown>): boolean {
  const remaining = window.remainingPct;
  if (typeof remaining === "number" && Number.isFinite(remaining) && remaining <= 0) return true;
  const used = window.usedPct;
  return typeof used === "number" && Number.isFinite(used) && used >= 100;
}

function windowHasRatio(window: Record<string, unknown>): boolean {
  return typeof window.remainingPct === "number" || typeof window.usedPct === "number";
}

function latestUsageReset(usage: unknown, nowMs: number): string | null {
  if (!isRecord(usage)) return null;
  let exhaustedAt: number | null = null;
  let earliestBare: number | null = null;
  const horizon = nowMs + USAGE_HORIZON_MS;
  for (const window of Object.values(usage)) {
    if (!isRecord(window) || typeof window.resetsAt !== "string") continue;
    const stamp = Date.parse(window.resetsAt);
    if (!Number.isFinite(stamp) || stamp <= nowMs) continue;
    if (windowExhausted(window)) {
      if (exhaustedAt === null || stamp < exhaustedAt) exhaustedAt = stamp;
      continue;
    }
    if (!windowHasRatio(window) && stamp <= horizon && (earliestBare === null || stamp < earliestBare)) {
      earliestBare = stamp;
    }
  }
  const chosen = exhaustedAt ?? earliestBare;
  return chosen === null ? null : new Date(chosen).toISOString();
}

export function parseSlotList(raw: string, nowMs: number): SlotList {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "").trim());
  } catch {
    throw new AswapError("aswap list returned invalid JSON");
  }
  const data = stripSecrets(parsed);
  if (!isRecord(data) || !Array.isArray(data.accounts)) throw new AswapError("aswap list returned invalid JSON");
  const accounts: AccountSnapshot[] = [];
  for (const entry of data.accounts) {
    if (!isRecord(entry)) continue;
    const number = integer(entry.number);
    if (number === null) continue;
    accounts.push({
      number,
      disabled: entry.disabled === true,
      quarantined: entry.quarantined === true,
      usageResetsAt: latestUsageReset(entry.usage, nowMs),
    });
  }
  return {
    activeAccountNumber: integer(data.activeAccountNumber),
    accounts,
  };
}

export function parseSwitchedSlot(raw: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "").trim());
  } catch {
    throw new AswapError("aswap switch returned invalid JSON");
  }
  const data = stripSecrets(parsed);
  if (!isRecord(data)) throw new AswapError("aswap switch returned invalid JSON");
  const active = integer(data.activeAccountNumber);
  if (active !== null) return active;
  if (isRecord(data.to)) return integer(data.to.number);
  return null;
}

export async function listSlots(runner: CommandRunner, timeoutMs: number, nowMs: number): Promise<SlotList> {
  let stdout = "";
  try {
    const result = await runner.exec("aswap", ["list", "--json", "--cached"], { timeoutMs });
    stdout = result.stdout;
  } catch {
    throw new AswapError("aswap list failed");
  }
  return parseSlotList(stdout, nowMs);
}

export async function switchSlot(runner: CommandRunner, slot: number, timeoutMs: number): Promise<number | null> {
  let stdout = "";
  try {
    const result = await runner.exec("aswap", ["switch", String(slot), "--json", "--no-verify"], { timeoutMs });
    stdout = result.stdout;
  } catch {
    throw new AswapError("aswap switch failed");
  }
  return parseSwitchedSlot(stdout);
}

export function resolveSound(override?: SoundConfig): { count: number; frequencyHz: number; durationMs: number; gapMs: number } {
  const sound = {
    count: override?.count ?? DEFAULT_SOUND.count,
    frequencyHz: override?.frequencyHz ?? DEFAULT_SOUND.frequencyHz,
    durationMs: override?.durationMs ?? DEFAULT_SOUND.durationMs,
    gapMs: override?.gapMs ?? DEFAULT_SOUND.gapMs,
  };
  const valid = Number.isInteger(sound.count) && sound.count >= 1 && sound.count <= 5
    && Number.isInteger(sound.frequencyHz) && sound.frequencyHz >= 200 && sound.frequencyHz <= 5000
    && Number.isInteger(sound.durationMs) && sound.durationMs >= 50 && sound.durationMs <= 2000
    && Number.isInteger(sound.gapMs) && sound.gapMs >= 0 && sound.gapMs <= 2000;
  return valid ? sound : DEFAULT_SOUND;
}

export function beepInvocation(sound: { count: number; frequencyHz: number; durationMs: number; gapMs: number }): {
  args: string[];
  timeoutMs: number;
} {
  const parts: string[] = [];
  for (let index = 0; index < sound.count; index += 1) {
    if (index > 0) parts.push(`Start-Sleep -Milliseconds ${sound.gapMs}`);
    parts.push(`[console]::beep(${sound.frequencyHz},${sound.durationMs})`);
  }
  return {
    args: ["-NoProfile", "-Command", parts.join("; ")],
    timeoutMs: sound.count * (sound.durationMs + sound.gapMs) + 5000,
  };
}

export async function playAlertSound(
  runner: CommandRunner,
  override?: SoundConfig,
): Promise<void> {
  const invocation = beepInvocation(resolveSound(override));
  await runner.exec("powershell.exe", invocation.args, { timeoutMs: invocation.timeoutMs });
}
