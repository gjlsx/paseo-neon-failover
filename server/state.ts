import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { FailoverState, Logger } from "./types.js";

export function emptyState(): FailoverState {
  return {
    lastKnownActiveSlot: null,
    slots: {},
    agentLaunchSlots: {},
    pendingSwitchVerify: {},
    ruleRetries: {},
    recentAlerts: {},
  };
}

export function createMutex(): { run<T>(fn: () => Promise<T>): Promise<T> } {
  let tail: Promise<void> = Promise.resolve();
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      const result = tail.then(fn, fn);
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}

export async function atomicWrite(filePath: string, text: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, text, "utf8");
  try {
    await rename(tmp, filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "EPERM") {
      await rm(tmp, { force: true });
      throw error;
    }
    await rm(filePath, { force: true });
    try {
      await rename(tmp, filePath);
    } catch (renameError) {
      await rm(tmp, { force: true });
      throw renameError;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isSlotMap(value: unknown): value is FailoverState["slots"] {
  if (!isRecord(value)) return false;
  return Object.values(value).every((entry) => {
    if (!isRecord(entry)) return false;
    return typeof entry.limitedAt === "string"
      && typeof entry.limitedUntil === "string"
      && typeof entry.reason === "string";
  });
}

function isNumberMap(value: unknown): value is Record<string, number> {
  if (!isRecord(value)) return false;
  return Object.values(value).every((entry) => typeof entry === "number" && Number.isInteger(entry));
}

function isPendingMap(value: unknown): value is FailoverState["pendingSwitchVerify"] {
  if (!isRecord(value)) return false;
  return Object.values(value).every((entry) => {
    if (!isRecord(entry)) return false;
    return typeof entry.targetSlot === "number"
      && Number.isInteger(entry.targetSlot)
      && typeof entry.switchedAt === "string"
      && (entry.fromTurnId === null || typeof entry.fromTurnId === "string");
  });
}

function isRetryMap(value: unknown): value is FailoverState["ruleRetries"] {
  if (!isRecord(value)) return false;
  return Object.values(value).every((entry) => {
    if (!isRecord(entry)) return false;
    return typeof entry.count === "number" && Number.isInteger(entry.count) && typeof entry.lastAt === "string";
  });
}

function isStringMap(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
  return Object.values(value).every((entry) => typeof entry === "string");
}

export function parseState(text: string): FailoverState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("state file is not valid JSON");
  }
  if (!isRecord(parsed)) throw new Error("state file schema is invalid");
  const lastKnown = parsed.lastKnownActiveSlot;
  if (!(lastKnown === null || (typeof lastKnown === "number" && Number.isInteger(lastKnown)))) {
    throw new Error("state file schema is invalid");
  }
  if (!isSlotMap(parsed.slots) || !isNumberMap(parsed.agentLaunchSlots) || !isPendingMap(parsed.pendingSwitchVerify)) {
    throw new Error("state file schema is invalid");
  }
  if (!isRetryMap(parsed.ruleRetries) || !isStringMap(parsed.recentAlerts)) {
    throw new Error("state file schema is invalid");
  }
  return {
    lastKnownActiveSlot: lastKnown,
    slots: parsed.slots,
    agentLaunchSlots: parsed.agentLaunchSlots,
    pendingSwitchVerify: parsed.pendingSwitchVerify,
    ruleRetries: parsed.ruleRetries,
    recentAlerts: parsed.recentAlerts,
  };
}

export function serializeState(state: FailoverState): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

export async function readState(filePath: string, logger: Logger): Promise<FailoverState> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
    throw error;
  }
  try {
    return parseState(text);
  } catch {
    logger.error("state file invalid, starting from an empty state");
    return emptyState();
  }
}

export async function writeState(filePath: string, state: FailoverState): Promise<void> {
  await atomicWrite(filePath, serializeState(state));
}

export async function fileMtimeMs(filePath: string): Promise<number | null> {
  try {
    const info = await stat(filePath);
    return info.mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
