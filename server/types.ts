export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type SourceKind = "failed" | "canceled" | "completed_warning";

export type RuleAction =
  | "failover_aswap_reload_continue"
  | "alert_user"
  | "reload_continue"
  | "ignore";

export interface SoundConfig {
  count?: number;
  frequencyHz?: number;
  durationMs?: number;
  gapMs?: number;
}

export interface RuleMatch {
  sourceKinds: SourceKind[];
  anyPatterns: string[];
  allPatterns?: string[];
  caseInsensitive?: boolean;
}

export interface FailoverRule {
  id: string;
  enabled: boolean;
  description: string;
  match: RuleMatch;
  action: RuleAction;
  cooldownMinutes?: number;
  maxRetries?: number;
  continuePrompt?: string;
  notificationTitle?: string;
  notificationBody?: string;
  sound?: SoundConfig;
}

export interface RulesDocument {
  version?: 1;
  alertDedupSeconds: number;
  architectModel: string;
  includeIdentityPatterns: string[];
  excludeIdentityPatterns: string[];
  excludeTitlePatterns: string[];
  rules: FailoverRule[];
}

export interface SlotLimit {
  limitedAt: string;
  limitedUntil: string;
  reason: string;
}

export interface PendingSwitch {
  targetSlot: number;
  switchedAt: string;
  fromTurnId: string | null;
}

export interface RuleRetry {
  count: number;
  lastAt: string;
}

export interface FailoverState {
  lastKnownActiveSlot: number | null;
  slots: Record<string, SlotLimit>;
  agentLaunchSlots: Record<string, number>;
  pendingSwitchVerify: Record<string, PendingSwitch>;
  ruleRetries: Record<string, RuleRetry>;
  recentAlerts: Record<string, string>;
}

export interface AccountSnapshot {
  number: number;
  disabled: boolean;
  quarantined: boolean;
  usageResetsAt: string | null;
}

export interface SlotList {
  activeAccountNumber: number | null;
  accounts: AccountSnapshot[];
}

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  exec(command: string, args: string[], options: { timeoutMs: number }): Promise<CommandResult>;
}

export type NotifyStatus = "sent" | "suppressed" | "deduplicated" | "rate_limited";

export interface NotificationInput {
  title: string;
  body: string;
  key: string;
  agentId: string;
}

export interface Notifier {
  send(input: NotificationInput): Promise<NotifyStatus>;
}

export interface AgentSnapshotView {
  status: "error" | "initializing" | "idle" | "running" | "closed";
  model: string | null;
  currentModeId: string | null;
  title: string | null;
  activeTurn: { turnId: string } | null;
}

export interface TimelineEntry {
  turnId?: string;
  itemType: string;
  text?: string;
}

export interface TimelineRefetchOptions {
  direction: "tail";
  limit: 1;
  wholeTurns: true;
}

export interface AgentClient {
  refresh(agentId: string): Promise<AgentSnapshotView | null>;
  reload(agentId: string): Promise<void>;
  send(agentId: string, text: string, options: { activeTurnBehavior: "queue" }): Promise<void>;
  refetchTimeline(agentId: string, options: TimelineRefetchOptions): Promise<TimelineEntry[]>;
}

export interface Clock {
  now(): number;
}

export interface Logger {
  info(message: string): void;
  error(message: string): void;
}

export type TurnOutcome =
  | { kind: "completed" }
  | { kind: "failed"; error: { message: string; code?: string } }
  | { kind: "canceled"; reason: string };

export interface TurnAgent {
  id: string;
  provider: string;
  background: boolean;
  parentAgentId: string | null;
  title: string | null;
  metadata: Record<string, JsonValue>;
}

export interface TurnInput {
  agent: TurnAgent;
  turnId: string | null;
  outcome: TurnOutcome;
}

export interface CreateRoleInput {
  provider: string;
  systemPrompt?: string;
  metadata?: Record<string, JsonValue>;
}

export interface OpenSlotInput {
  agentId: string;
  provider: string;
  background: boolean;
  purpose?: "interactive" | "history";
  reason?: "create" | "resume" | "refresh" | "import";
}
