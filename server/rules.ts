import { readFile } from "node:fs/promises";
import { atomicWrite, fileMtimeMs } from "./state.js";
import type { FailoverRule, Logger, RulesDocument, SourceKind } from "./types.js";

const SOURCE_KINDS: readonly SourceKind[] = ["failed", "canceled", "completed_warning"];
const ACTIONS = [
  "failover_aswap_reload_continue",
  "alert_user",
  "reload_continue",
  "ignore",
] as const;
const IDENTITY_HEAD_CHARS = 240;
const MAX_RULES = 100;
const MAX_PATTERN_LENGTH = 1000;
const SECRET_KEY = "access_token|refresh_token|id_token|api_key|apikey|password|secret|authorization|token|credential|credentials";

export const DEFAULT_CONTINUE_PROMPT = "已自动切换至备用账号（槽位 {{slot}}）并原地重载会话，请先核对当前上下文与工作树状态，勿重复派工或重复提交，然后继续完成未尽步骤。";

export const DEFAULT_RELOAD_CONTINUE_PROMPT = "已原地重载当前会话，请先核对当前上下文与工作树状态，勿重复派工或重复提交，然后继续完成未尽步骤。";

export function renderContinuePrompt(
  prompt: string | undefined,
  slot: number | null,
  fallback = DEFAULT_CONTINUE_PROMPT,
): string {
  const text = prompt && prompt.trim() ? prompt : fallback;
  return text.replaceAll("{{slot}}", slot === null ? "" : String(slot));
}

export function builtinRules(): RulesDocument {
  return {
    version: 1,
    alertDedupSeconds: 60,
    architectModel: "gemini-4-neon",
    includeIdentityPatterns: ["你是「架构师 · Neon」"],
    excludeIdentityPatterns: [
      "你是「检查员 · Neon」",
      "你是小青",
      "你是小白",
      "你是「大法师",
      "你是「程序猿",
      "你是「观察家",
    ],
    excludeTitlePatterns: ["检查员", "小青", "小白", "大法师", "程序猿", "观察家"],
    rules: [
      {
        id: "quota_limit_failover",
        enabled: true,
        description: "5 小时或用量限额：冷却该会话启动槽位，切到健康备用槽，并在当前会话原地续跑。",
        match: {
          sourceKinds: ["failed", "completed_warning"],
          anyPatterns: [
            "usage limit",
            "5-hour",
            "5 hour",
            "quota exhausted",
            "RESOURCE_EXHAUSTED",
            "limit has been reached",
            "hit your limit",
            "rate limit.*reset",
            "too many requests.*reset",
          ],
          caseInsensitive: true,
        },
        action: "failover_aswap_reload_continue",
        cooldownMinutes: 300,
        continuePrompt: DEFAULT_CONTINUE_PROMPT,
        notificationTitle: "架构师账号限额",
        notificationBody: "备用槽位都在冷却，或切号后无法在当前窗口续跑。",
      },
      {
        id: "location_not_supported",
        enabled: true,
        description: "地区不支持 API：不切号，立即三声长鸣并通知检查 VPN / 代理。",
        match: {
          sourceKinds: ["failed", "canceled", "completed_warning"],
          anyPatterns: [
            "User location is not supported",
            "FAILED_PRECONDITION",
            "location is not supported for the API",
          ],
          caseInsensitive: true,
        },
        action: "alert_user",
        notificationTitle: "架构师地区限制",
        notificationBody: "检测到地区不支持当前 API。请检查 VPN 或代理节点。本次不切换账号。",
      },
      {
        id: "user_canceled_ignore",
        enabled: true,
        description: "用户主动取消，静默忽略。",
        match: {
          sourceKinds: ["canceled"],
          anyPatterns: [
            "^(user_?cancel(ed|led)?|cancel(ed|led)?|abort(ed)?_by_user|interrupted_by_user)$",
          ],
          caseInsensitive: true,
        },
        action: "ignore",
      },
      {
        id: "catch_all_abnormal_interruption",
        enabled: true,
        description: "未被自动恢复的异常中断：三声长鸣并通知。",
        match: {
          sourceKinds: ["failed", "canceled", "completed_warning"],
          anyPatterns: [".+"],
          caseInsensitive: true,
        },
        action: "alert_user",
        notificationTitle: "架构师会话异常中断",
        notificationBody: "出现未被自动恢复的异常中断。",
      },
    ],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0 && item.length <= MAX_PATTERN_LENGTH);
}

function invalid(field: string): never {
  throw new Error(`rules file schema is invalid: ${field}`);
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") invalid(field);
  return value;
}

function optionalNumber(value: unknown, field: string, integer = false): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) invalid(field);
  if (integer && !Number.isInteger(value)) invalid(field);
  return value;
}

function parseRule(value: unknown, index: number, ids: Set<string>): FailoverRule {
  if (!isRecord(value)) invalid(`rules[${index}]`);
  if (typeof value.id !== "string" || value.id.trim() === "" || value.id.length > 120) invalid(`rules[${index}].id`);
  if (ids.has(value.id)) invalid(`rules[${index}].id`);
  ids.add(value.id);
  if (typeof value.enabled !== "boolean") invalid(`rules[${index}].enabled`);
  if (typeof value.description !== "string") invalid(`rules[${index}].description`);
  if (!isRecord(value.match)) invalid(`rules[${index}].match`);
  if (!Array.isArray(value.match.sourceKinds) || value.match.sourceKinds.length === 0) invalid(`rules[${index}].match.sourceKinds`);
  const sourceKinds: SourceKind[] = [];
  for (const kind of value.match.sourceKinds) {
    if (typeof kind !== "string" || !SOURCE_KINDS.includes(kind as SourceKind)) invalid(`rules[${index}].match.sourceKinds`);
    sourceKinds.push(kind as SourceKind);
  }
  if (!isStringArray(value.match.anyPatterns)) invalid(`rules[${index}].match.anyPatterns`);
  if (value.match.allPatterns !== undefined && !isStringArray(value.match.allPatterns)) invalid(`rules[${index}].match.allPatterns`);
  if (value.match.caseInsensitive !== undefined && typeof value.match.caseInsensitive !== "boolean") {
    invalid(`rules[${index}].match.caseInsensitive`);
  }
  if (typeof value.action !== "string" || !ACTIONS.includes(value.action as FailoverRule["action"])) {
    invalid(`rules[${index}].action`);
  }
  const match: FailoverRule["match"] = {
    sourceKinds,
    anyPatterns: value.match.anyPatterns,
  };
  if (value.match.allPatterns !== undefined) match.allPatterns = value.match.allPatterns;
  if (value.match.caseInsensitive !== undefined) match.caseInsensitive = value.match.caseInsensitive;
  const rule: FailoverRule = {
    id: value.id,
    enabled: value.enabled,
    description: value.description,
    match,
    action: value.action as FailoverRule["action"],
  };
  const cooldown = optionalNumber(value.cooldownMinutes, `rules[${index}].cooldownMinutes`);
  const maxRetries = optionalNumber(value.maxRetries, `rules[${index}].maxRetries`, true);
  const continuePrompt = optionalString(value.continuePrompt, `rules[${index}].continuePrompt`);
  const notificationTitle = optionalString(value.notificationTitle, `rules[${index}].notificationTitle`);
  const notificationBody = optionalString(value.notificationBody, `rules[${index}].notificationBody`);
  if (cooldown !== undefined) rule.cooldownMinutes = cooldown;
  if (maxRetries !== undefined) rule.maxRetries = maxRetries;
  if (continuePrompt !== undefined) rule.continuePrompt = continuePrompt;
  if (notificationTitle !== undefined) rule.notificationTitle = notificationTitle;
  if (notificationBody !== undefined) rule.notificationBody = notificationBody;
  if (value.sound !== undefined) {
    if (!isRecord(value.sound)) invalid(`rules[${index}].sound`);
    rule.sound = {
      count: optionalNumber(value.sound.count, `rules[${index}].sound.count`, true),
      frequencyHz: optionalNumber(value.sound.frequencyHz, `rules[${index}].sound.frequencyHz`, true),
      durationMs: optionalNumber(value.sound.durationMs, `rules[${index}].sound.durationMs`, true),
      gapMs: optionalNumber(value.sound.gapMs, `rules[${index}].sound.gapMs`, true),
    };
  }
  return rule;
}

function parseStringList(value: unknown, field: string, fallback: string[]): string[] {
  if (value === undefined) return fallback;
  if (!isStringArray(value)) invalid(field);
  return value;
}

export function parseRulesDocument(text: string): RulesDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("rules file is not valid JSON");
  }
  if (!isRecord(parsed)) invalid("root");
  if (parsed.version !== undefined && parsed.version !== 1) invalid("version");
  const defaults = builtinRules();
  if (!Array.isArray(parsed.rules) || parsed.rules.length > MAX_RULES) invalid("rules");
  const ids = new Set<string>();
  const rules = parsed.rules.map((rule, index) => parseRule(rule, index, ids));
  const dedup = optionalNumber(parsed.alertDedupSeconds, "alertDedupSeconds");
  const architectModel = optionalString(parsed.architectModel, "architectModel");
  return {
    version: 1,
    alertDedupSeconds: dedup === undefined ? defaults.alertDedupSeconds : dedup,
    architectModel: architectModel && architectModel.trim() ? architectModel : defaults.architectModel,
    includeIdentityPatterns: parseStringList(parsed.includeIdentityPatterns, "includeIdentityPatterns", defaults.includeIdentityPatterns),
    excludeIdentityPatterns: parseStringList(parsed.excludeIdentityPatterns, "excludeIdentityPatterns", defaults.excludeIdentityPatterns),
    excludeTitlePatterns: parseStringList(parsed.excludeTitlePatterns, "excludeTitlePatterns", defaults.excludeTitlePatterns),
    rules,
  };
}

export function serializeRules(doc: RulesDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export interface CompiledRule extends FailoverRule {
  any: RegExp[];
  all: RegExp[];
}

export function compileRules(rules: FailoverRule[], logger: Logger): CompiledRule[] {
  const compiled: CompiledRule[] = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    try {
      const flags = rule.match.caseInsensitive ? "i" : "";
      compiled.push({
        ...rule,
        any: rule.match.anyPatterns.map((pattern) => new RegExp(pattern, flags)),
        all: (rule.match.allPatterns ?? []).map((pattern) => new RegExp(pattern, flags)),
      });
    } catch {
      logger.error(`skip rule ${rule.id}: invalid pattern`);
    }
  }
  return compiled;
}

export function matchRule(rules: CompiledRule[], sourceKind: SourceKind, text: string): CompiledRule | null {
  for (const rule of rules) {
    if (!rule.match.sourceKinds.includes(sourceKind)) continue;
    if (rule.any.length === 0 && rule.all.length === 0) continue;
    const anyOk = rule.any.length === 0 || rule.any.some((pattern) => pattern.test(text));
    const allOk = rule.all.every((pattern) => pattern.test(text));
    if (anyOk && allOk) return rule;
  }
  return null;
}

export interface LoadedRules {
  doc: RulesDocument;
  compiled: CompiledRule[];
  mtimeMs: number;
  fallback: boolean;
}

export function createRulesLoader(filePath: string, logger: Logger): {
  load(): Promise<LoadedRules>;
} {
  let cache: LoadedRules | null = null;
  return {
    async load(): Promise<LoadedRules> {
      const mtimeMs = await fileMtimeMs(filePath);
      if (mtimeMs === null) {
        const doc = builtinRules();
        await atomicWrite(filePath, serializeRules(doc));
        const written = await fileMtimeMs(filePath);
        cache = {
          doc,
          compiled: compileRules(doc.rules, logger),
          mtimeMs: written ?? Date.now(),
          fallback: false,
        };
        logger.info("created default rules file");
        return cache;
      }
      if (cache && cache.mtimeMs === mtimeMs) return cache;
      try {
        const text = await readFile(filePath, "utf8");
        const doc = parseRulesDocument(text);
        cache = { doc, compiled: compileRules(doc.rules, logger), mtimeMs, fallback: false };
        return cache;
      } catch {
        logger.error("rules file invalid, using builtin rules");
        const doc = builtinRules();
        cache = { doc, compiled: compileRules(doc.rules, logger), mtimeMs, fallback: true };
        return cache;
      }
    },
  };
}

const WARNING_MARK = "⚠";

function isWarningLine(line: string): boolean {
  return line.trim().startsWith(WARNING_MARK);
}

function lastParagraph(text: string): string {
  const parts = text.replace(/\r\n/g, "\n").split(/\n\s*\n/);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index]?.trim() ?? "";
    if (part) return part;
  }
  return "";
}

/**
 * Keep a warning that opens the message or the last paragraph, including a short
 * single-newline tail. A ⚠ cited inside a normal reply stays out.
 */
export function extractWarningBlocks(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith(WARNING_MARK)) return [trimmed];
  const last = lastParagraph(trimmed);
  if (!last) return [];
  const lines = last.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  const first = lines[0];
  if (!first) return [];
  if (isWarningLine(first)) return [last];
  let lastWarnIdx = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (isWarningLine(lines[index] ?? "")) {
      lastWarnIdx = index;
      break;
    }
  }
  if (lastWarnIdx < 0) return [];
  let startIdx = lastWarnIdx;
  while (startIdx > 0 && isWarningLine(lines[startIdx - 1] ?? "")) startIdx -= 1;
  return [lines.slice(startIdx).join("\n")];
}

export function outcomeText(outcome: { kind: "completed" } | { kind: "failed"; error: { message: string; code?: string } } | { kind: "canceled"; reason: string }): string {
  if (outcome.kind === "failed") return [outcome.error.code, outcome.error.message].filter(Boolean).join(": ");
  if (outcome.kind === "canceled") return outcome.reason;
  return "";
}

export function combineTexts(parts: string[]): string {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    kept.push(trimmed);
  }
  return kept.join("\n");
}

const RESET_RE = /resets in\s+((?:\d+(?:\.\d+)?h)?\s*(?:\d+(?:\.\d+)?m)?\s*(?:\d+(?:\.\d+)?s)?)/gi;
const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

export function parseResetTime(text: string, nowMs: number): string | null {
  let duration: string | null = null;
  for (const match of text.matchAll(RESET_RE)) {
    if (match[1]?.trim()) duration = match[1];
  }
  if (duration) {
    let seconds = 0;
    for (const part of duration.replace(/\s+/g, "").matchAll(/(\d+(?:\.\d+)?)([hms])/g)) {
      const amount = Number(part[1]);
      if (part[2] === "h") seconds += amount * 3600;
      else if (part[2] === "m") seconds += amount * 60;
      else seconds += amount;
    }
    if (seconds > 0) return new Date(nowMs + seconds * 1000).toISOString();
  }
  let latest = Number.NaN;
  for (const match of text.matchAll(ISO_RE)) {
    const stamp = Date.parse(match[0]);
    if (Number.isFinite(stamp) && stamp > nowMs && !(stamp < latest)) latest = stamp;
  }
  return Number.isFinite(latest) ? new Date(latest).toISOString() : null;
}

export function identityHead(systemPrompt: string): string {
  return systemPrompt.slice(0, IDENTITY_HEAD_CHARS);
}

export function classifyIdentity(
  doc: RulesDocument,
  input: { provider: string; systemPrompt?: string },
): "architect" | "excluded" | null {
  if (input.provider !== "antigravity") return null;
  if (typeof input.systemPrompt !== "string" || input.systemPrompt.trim() === "") return null;
  const head = identityHead(input.systemPrompt);
  if (doc.excludeIdentityPatterns.some((pattern) => head.includes(pattern))) return "excluded";
  if (doc.includeIdentityPatterns.some((pattern) => head.includes(pattern))) return "architect";
  return null;
}

const SECRET_KEY_EXACT = new RegExp(`^(?:${SECRET_KEY})$`, "i");
const REDACT_JSON_DEPTH_LIMIT = 6;

function tryParseJsonContainer(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function findJsonContainerEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) return index;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function redactInlineText(text: string): string {
  // Regex sources are built from plain strings so JS does not interpret \s / \\ escapes.
  const BS = "\\\\*";
  const QUOTE = "[\"']";
  const gap = "(?:\\\\[nrt]|\\s)*";
  const prefix = `(?<![A-Za-z0-9_])(?:${BS}${QUOTE})?(?<key>${SECRET_KEY})(?![A-Za-z0-9_])(?:${BS}${QUOTE})?\\s*[:=]${gap}`;
  const assignmentQuoted = new RegExp(
    `(?<prefix>${prefix})(?<delim>${BS}${QUOTE})(?<val>(?:\\\\.|(?!\\k<delim>)[\\s\\S])*?)\\k<delim>`,
    "gi",
  );
  const assignmentBare = new RegExp(
    `(?<prefix>${prefix})(?<val>Bearer\\s+\\[redacted\\]|\\[redacted\\]|(?:Bearer\\s+)?[^\\s"',}\\]]+)`,
    "gi",
  );
  return text
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]")
    .replace(assignmentQuoted, (_match, ...args: unknown[]) => {
      const groups = args[args.length - 1] as { prefix: string; delim: string };
      return `${groups.prefix}${groups.delim}[redacted]${groups.delim}`;
    })
    .replace(assignmentBare, (_match, ...args: unknown[]) => {
      const groups = args[args.length - 1] as { prefix: string; val: string };
      if (groups.val === "[redacted]" || groups.val === "Bearer [redacted]") return _match;
      return `${groups.prefix}${groups.val.startsWith("Bearer ") ? "Bearer " : ""}[redacted]`;
    })
    .replace(/\bBearer\s+(?!\[redacted\])[^\s"'\\,}\]]+/gi, "Bearer [redacted]")
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, "[redacted-token]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted-token]")
    .replace(/\bAIza[0-9A-Za-z_-]{10,}/g, "[redacted-token]");
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > REDACT_JSON_DEPTH_LIMIT) return "[redacted]";
  if (typeof value === "string") {
    return redactText(value, depth + 1);
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY_EXACT.test(key) ? "[redacted]" : redactValue(item, depth + 1);
    }
    return out;
  }
  return value;
}

function redactEmbeddedJson(text: string, depth: number): string {
  if (depth > REDACT_JSON_DEPTH_LIMIT) return text;
  let out = "";
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (ch !== "{" && ch !== "[") {
      out += ch;
      index += 1;
      continue;
    }
    const end = findJsonContainerEnd(text, index);
    if (end < 0) {
      out += ch;
      index += 1;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.slice(index, end + 1));
    } catch {
      out += ch;
      index += 1;
      continue;
    }
    if (parsed === null || typeof parsed !== "object") {
      out += ch;
      index += 1;
      continue;
    }
    out += JSON.stringify(redactValue(parsed, depth + 1));
    index = end + 1;
  }
  return out;
}

function redactText(text: string, depth: number): string {
  const parsed = tryParseJsonContainer(text);
  if (parsed !== undefined) {
    return JSON.stringify(redactValue(parsed, depth + 1));
  }
  const embedded = redactEmbeddedJson(text, depth);
  return redactInlineText(embedded);
}

export function redactSecrets(text: string): string {
  return redactText(text, 0);
}
