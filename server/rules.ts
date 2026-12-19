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
const SECRET_KEY = "access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|client[_-]?secret|secret[_-]?key|password|secret|authorization|proxy-authorization|cookie|set[_-]?cookie|token|credential|credentials|auth";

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

function looksLikeWarningContinuation(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith(WARNING_MARK)) return true;
  if (/^(?:Resets in)\b/i.test(trimmed)) return true;
  if (/^(?:FAILED_PRECONDITION|RESOURCE_EXHAUSTED|INTERNAL|UNAVAILABLE|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT|DEADLINE_EXCEEDED)\b/.test(trimmed)) return true;
  return false;
}

/**
 * Keep a warning that opens the message or ends it, including multi-line
 * continuations and blank lines inside formatted error containers such as JSON.
 * A ⚠ cited inside a normal reply, or a normal paragraph after a warning block,
 * stays out.
 */
export function extractWarningBlocks(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith(WARNING_MARK)) return [trimmed];
  const lines = trimmed.replace(/\r\n/g, "\n").split("\n");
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

  const picked: string[] = [];
  let braceDepth = 0;
  let inString = false;
  let escaped = false;
  let index = startIdx;
  while (index < lines.length) {
    const rawLine = lines[index] ?? "";
    const line = rawLine.trim();
    if (line === "") {
      if (braceDepth > 0) {
        picked.push("");
        index += 1;
        continue;
      }
      let next = index + 1;
      while (next < lines.length && (lines[next] ?? "").trim() === "") next += 1;
      if (next >= lines.length) break;
      if (looksLikeWarningContinuation(lines[next] ?? "")) {
        picked.push("");
        index += 1;
        continue;
      }
      return [];
    }
    picked.push(line);
    for (const ch of rawLine) {
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === "\"") inString = false;
      } else if (ch === "\"") {
        inString = true;
      } else if (ch === "{" || ch === "[") {
        braceDepth += 1;
      } else if (ch === "}" || ch === "]") {
        braceDepth = Math.max(0, braceDepth - 1);
      }
    }
    index += 1;
  }
  const block = picked.join("\n").trim();
  return block ? [block] : [];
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

const SECRET_KEY_SET = new Set([
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "apikey",
  "password",
  "secret",
  "clientsecret",
  "secretkey",
  "authorization",
  "token",
  "credential",
  "credentials",
  "auth",
  "cookie",
  "setcookie",
]);
const REDACT_JSON_DEPTH_LIMIT = 10;

function isSecretKey(key: string): boolean {
  return SECRET_KEY_SET.has(key.toLowerCase().replace(/[-_\s]/g, ""));
}

function tryParseJsonValue(text: string): { ok: boolean; value?: unknown } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false };
  const first = trimmed[0];
  if (first !== "{" && first !== "[" && first !== "\"") return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false };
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

const ASSIGN_KEY_RE = new RegExp(
  `(?<![A-Za-z0-9_])(?<key>(?:${SECRET_KEY}))(?![A-Za-z0-9_])(?:\\\\*["']?)\\s*(?:\\\\[nrt]|\\s)*[:=](?:\\\\[nrt]|\\s)*`,
  "gi",
);

function findJsonStringEnd(text: string, start: number): number {
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const ch = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
    } else if (ch === "\n" || ch === "\r") {
      return -1;
    } else if (ch === "\"") {
      return index;
    }
  }
  return -1;
}

function redactAssignmentValue(
  text: string,
  start: number,
  key: string,
): { replacement: string; nextIndex: number } {
  const normalizedKey = key.toLowerCase().replace(/[-_\s]/g, "");
  if (normalizedKey === "cookie" || normalizedKey === "setcookie") {
    let lineEnd = start;
    while (lineEnd < text.length && text[lineEnd] !== "\n" && text[lineEnd] !== "\r") lineEnd += 1;
    return { replacement: "[redacted]", nextIndex: lineEnd };
  }
  if (text.startsWith("[redacted]", start)) {
    return { replacement: "[redacted]", nextIndex: start + "[redacted]".length };
  }
  let p = start;
  let schemeText = "";
  const scheme = /^(Bearer|Basic|Digest|Token)\s+/i.exec(text.slice(p));
  if (scheme) {
    schemeText = scheme[0];
    p += scheme[0].length;
  }
  if (p >= text.length) {
    return { replacement: `${schemeText}[redacted]`, nextIndex: p };
  }
  if (text[p] === "{" || text[p] === "[") {
    const containerEnd = findJsonContainerEnd(text, p);
    if (containerEnd >= 0) {
      return {
        replacement: `${text.slice(start, p)}[redacted]`,
        nextIndex: containerEnd + 1,
      };
    }
    let lineEnd = p;
    while (lineEnd < text.length && text[lineEnd] !== "\n" && text[lineEnd] !== "\r") lineEnd += 1;
    return { replacement: `${text.slice(start, p)}[redacted]`, nextIndex: lineEnd };
  }
  let backslashes = 0;
  while (text[p + backslashes] === "\\") backslashes += 1;
  const quote = text[p + backslashes];
  if (quote === "\"" || quote === "'") {
    const openEnd = p + backslashes + 1;
    let closeQuote = -1;
    for (let index = openEnd; index < text.length; index += 1) {
      if (text[index] !== quote) continue;
      let count = 0;
      let back = index - 1;
      while (back >= openEnd && text[back] === "\\") {
        count += 1;
        back -= 1;
      }
      if (count === backslashes) {
        closeQuote = index;
        break;
      }
    }
    if (closeQuote < 0) {
      return { replacement: `${schemeText}[redacted]`, nextIndex: text.length };
    }
    const contentStart = openEnd;
    const contentEnd = closeQuote - backslashes;
    const content = text.slice(contentStart, Math.max(contentStart, contentEnd));
    if (content === "[redacted]") {
      return {
        replacement: `${text.slice(start, p)}${text.slice(p, closeQuote + 1)}`,
        nextIndex: closeQuote + 1,
      };
    }
    const opening = text.slice(p, openEnd);
    const closing = text.slice(Math.max(openEnd, closeQuote - backslashes), closeQuote + 1);
    return {
      replacement: `${text.slice(start, p)}${opening}[redacted]${closing}`,
      nextIndex: closeQuote + 1,
    };
  }
  let end = p;
  while (end < text.length) {
    const ch = text[end] ?? "";
    if (/[\s"',}\]]/.test(ch)) break;
    end += 1;
  }
  if (end === p) end = p + 1;
  const token = text.slice(p, end);
  if (token.startsWith("[redacted]")) {
    return { replacement: text.slice(start, end), nextIndex: end };
  }
  return {
    replacement: `${text.slice(start, p)}[redacted]`,
    nextIndex: end,
  };
}

function redactAssignments(text: string): string {
  let out = "";
  let cursor = 0;
  ASSIGN_KEY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ASSIGN_KEY_RE.exec(text)) !== null) {
    const valueStart = match.index + match[0].length;
    if (valueStart < cursor) continue;
    out += text.slice(cursor, valueStart);
    const result = redactAssignmentValue(text, valueStart, match.groups?.key ?? "");
    out += result.replacement;
    cursor = result.nextIndex;
    ASSIGN_KEY_RE.lastIndex = Math.max(cursor, valueStart + 1);
  }
  out += text.slice(cursor);
  return out;
}

function redactStandaloneAuth(text: string): string {
  const authRe = /\b(Bearer|Basic|Digest)\s+/gi;
  let out = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = authRe.exec(text)) !== null) {
    const valueStart = match.index + match[0].length;
    if (valueStart < cursor) continue;
    out += text.slice(cursor, match.index) + match[0];
    const result = redactAssignmentValue(text, valueStart, "authorization");
    out += result.replacement;
    cursor = result.nextIndex;
    authRe.lastIndex = Math.max(cursor, valueStart + 1);
  }
  out += text.slice(cursor);
  return out;
}

function redactInlineText(text: string): string {
  return redactStandaloneAuth(redactAssignments(text))
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]")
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
      out[key] = isSecretKey(key) ? "[redacted]" : redactValue(item, depth + 1);
    }
    return out;
  }
  return value;
}

function redactEmbeddedJson(text: string, depth: number): string {
  if (depth > REDACT_JSON_DEPTH_LIMIT) return "[redacted]";
  let out = "";
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "\"") {
      const end = findJsonStringEnd(text, index);
      if (end > index) {
        try {
          const parsed: unknown = JSON.parse(text.slice(index, end + 1));
          if (typeof parsed === "string") {
            out += JSON.stringify(redactText(parsed, depth + 1));
            index = end + 1;
            continue;
          }
        } catch {
          // fall through and copy the quote character
        }
      }
      out += ch;
      index += 1;
      continue;
    }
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
  if (depth > REDACT_JSON_DEPTH_LIMIT) return "[redacted]";
  const parsed = tryParseJsonValue(text);
  if (parsed.ok) {
    const value = parsed.value;
    if (typeof value === "string") {
      return JSON.stringify(redactText(value, depth + 1));
    }
    if (value !== null && typeof value === "object") {
      return JSON.stringify(redactValue(value, depth + 1));
    }
    return text.trim();
  }
  const embedded = redactEmbeddedJson(text, depth);
  return redactInlineText(embedded);
}

export function redactSecrets(text: string): string {
  return redactText(text, 0);
}
