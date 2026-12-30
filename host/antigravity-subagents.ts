import type { Database } from "bun:sqlite";
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { ANTIGRAVITY_SUBAGENT_META_KEY, antigravitySessionOfCall } from "../shared/timeline.ts";
import { readOnlyConnection } from "./usage-data.ts";

const ANTIGRAVITY_SUBAGENT_TOOL = "invoke_subagent";
const ANTIGRAVITY_MANAGE_SUBAGENTS_TOOL = "manage_subagents";
const ANTIGRAVITY_SEND_MESSAGE_TOOL = "send_message";
const TRACKED_ANTIGRAVITY_TOOLS = new Set([ANTIGRAVITY_SUBAGENT_TOOL, ANTIGRAVITY_MANAGE_SUBAGENTS_TOOL, ANTIGRAVITY_SEND_MESSAGE_TOOL]);
const ANTIGRAVITY_SUMMARIES_DB = "conversation_summaries.db";
const MAX_SUBAGENT_NESTING_DEPTH = 16;
const INITIAL_MIN_STEP_COUNT_TO_SETTLE = 2;
/** A `send_message` recipient that never resolves in `conversation_summaries.db` (e.g. a bad or non-descendant id) stops blocking steering after this many polls. */
const MAX_UNRESOLVED_RESUMED_POLLS = 2;
const ACTIVE_CASCADE_STATUSES = new Set([
  "CASCADE_RUN_STATUS_RUNNING",
  "CASCADE_RUN_STATUS_BUSY",
  "CASCADE_RUN_STATUS_CANCELING",
]);
/** Enough of a child transcript's first line to hold the launch message and its prompt. */
const LAUNCH_LINE_MOST_BYTES = 256 * 1024;
/** When Antigravity truncates a very long prompt in transcript.jsonl, its start still identifies the invocation. */
const TRUNCATED_PROMPT_PREFIX = 200;

const CHILD_LAUNCH_MESSAGE = /\[Message\][^\n]*?\bsender=([^\s]+)[^\n]*?\bcontent=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>|$)/;

export interface AntigravitySubagentLaunch {
  sender: string | null;
  prompt: string;
}

export interface AntigravitySubagentSummaryRow {
  conversationId: string;
  parentConversationId: string;
  status: string;
  notFullyIdle: boolean;
  hasWaitingSteps: boolean;
  killed: boolean;
  stepCount: number;
}

export type AntigravitySubagentRunState = "running" | "idle" | "killed";
export type AntigravitySubagentStatus = "running" | "completed" | "stopped" | "killed";

export interface AntigravitySubagentTransition {
  toolCallId: string;
  childSessionId?: string;
  status: AntigravitySubagentStatus;
}

/** Where Antigravity writes its brain folders (`~/.gemini/antigravity-cli`, under the profile's HOME when set). */
export function antigravityAppDataDir(environment: Record<string, string | undefined>): string {
  const home = environment.HOME || environment.USERPROFILE || process.env.HOME || homedir();
  return join(home, ".gemini", "antigravity-cli");
}

/** Reads the first line of an Antigravity subagent's transcript to learn who launched it and with which prompt. */
export function readAntigravitySubagentLaunch(appDataDir: string, childConversationId: string): AntigravitySubagentLaunch | null {
  const path = join(appDataDir, "brain", childConversationId, ".system_generated", "logs", "transcript.jsonl");
  const firstLine = readFirstLine(path, LAUNCH_LINE_MOST_BYTES);
  if (!firstLine) return null;
  try {
    const step = JSON.parse(firstLine) as { content?: unknown };
    if (typeof step.content !== "string") return null;
    const matched = CHILD_LAUNCH_MESSAGE.exec(step.content);
    if (!matched) return null;
    return { sender: matched[1] ?? null, prompt: matched[2] ?? "" };
  } catch {
    return null;
  }
}

function readFirstLine(path: string, mostBytes: number): string | null {
  let file: number | undefined;
  try {
    file = openSync(path, "r");
    const stats = fstatSync(file);
    if (!stats.isFile() || stats.size === 0) return null;
    const length = Math.min(stats.size, mostBytes);
    const buffer = Buffer.alloc(length);
    const bytesRead = readSync(file, buffer, 0, length, 0);
    const text = buffer.toString("utf8", 0, bytesRead);
    const newline = text.indexOf("\n");
    return newline === -1 ? text : text.slice(0, newline);
  } catch {
    return null;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

function promptMatchesPrefix(invokedPrompt: string, transcriptPrompt: string): boolean {
  if (transcriptPrompt.length < TRUNCATED_PROMPT_PREFIX) return false;
  return invokedPrompt.startsWith(transcriptPrompt.slice(0, TRUNCATED_PROMPT_PREFIX));
}

function promptOfInvokeSubagent(update: acp.ToolCall | acp.ToolCallUpdate): string | null {
  const prompt = (update.rawInput as { Prompt?: unknown } | null | undefined)?.Prompt;
  return typeof prompt === "string" ? prompt : null;
}

export function classifyAntigravitySubagentRow(row: AntigravitySubagentSummaryRow): AntigravitySubagentRunState | null {
  if (row.killed) return "killed";
  if (ACTIVE_CASCADE_STATUSES.has(row.status) || row.notFullyIdle || row.hasWaitingSteps) return "running";
  if (row.status === "CASCADE_RUN_STATUS_IDLE") return "idle";
  return null;
}

/**
 * Reads all descendant subagent rows from Antigravity's local `conversation_summaries.db`, ordered parent-before-child.
 * Uses `parent_conversation_id` (not `spawner_conversation_id` or `non_top_level`, which live `agy` leaves empty) and
 * avoids `immutable=1` so live WAL updates are visible.
 */
export function readAntigravitySubagentSummaries(appDataDir: string, rootSessionId: string): AntigravitySubagentSummaryRow[] | null {
  const dbPath = join(appDataDir, ANTIGRAVITY_SUMMARIES_DB);
  if (!existsSync(dbPath)) return null;
  let db: Database | undefined;
  try {
    db = readOnlyConnection(dbPath);
    const columns = new Set(
      (db.query("PRAGMA table_info(conversation_summaries)").all() as { name: string }[]).map((col) => col.name),
    );
    if (!columns.has("conversation_id") || !columns.has("parent_conversation_id") || !columns.has("status")) return null;
    const notFullyIdleExpr = columns.has("not_fully_idle") ? "cs.not_fully_idle" : "0";
    const hasWaitingStepsExpr = columns.has("has_waiting_steps") ? "cs.has_waiting_steps" : "0";
    const killedExpr = columns.has("killed") ? "cs.killed" : "0";
    const stepCountExpr = columns.has("step_count") ? "cs.step_count" : "0";
    const rows = db
      .query(
        `WITH RECURSIVE descendants(id, depth) AS (
           SELECT ?1, 0
           UNION
           SELECT cs.conversation_id, d.depth + 1
           FROM conversation_summaries cs
           JOIN descendants d ON cs.parent_conversation_id = d.id
           WHERE d.depth < ${MAX_SUBAGENT_NESTING_DEPTH}
         )
         SELECT cs.conversation_id AS conversationId,
                cs.parent_conversation_id AS parentConversationId,
                cs.status AS status,
                ${notFullyIdleExpr} AS notFullyIdle,
                ${hasWaitingStepsExpr} AS hasWaitingSteps,
                ${killedExpr} AS killed,
                ${stepCountExpr} AS stepCount,
                MIN(d.depth) AS depth
         FROM conversation_summaries cs
         JOIN descendants d ON cs.conversation_id = d.id
         WHERE cs.conversation_id <> ?1
         GROUP BY cs.conversation_id
         ORDER BY depth ASC, cs.conversation_id ASC`,
      )
      .all(rootSessionId) as {
      conversationId: string;
      parentConversationId: string;
      status: string;
      notFullyIdle: number | boolean | null;
      hasWaitingSteps: number | boolean | null;
      killed: number | boolean | null;
      stepCount: number | null;
    }[];
    return rows.map((row) => ({
      conversationId: row.conversationId,
      parentConversationId: row.parentConversationId,
      status: row.status,
      notFullyIdle: Boolean(row.notFullyIdle),
      hasWaitingSteps: Boolean(row.hasWaitingSteps),
      killed: Boolean(row.killed),
      stepCount: typeof row.stepCount === "number" ? row.stepCount : 0,
    }));
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/**
 * Pairs each Antigravity child conversation UUID (prefixed onto its tool calls) with the `invoke_subagent` tool call
 * that launched it, using the child's launch prompt from its local transcript.
 */
export class AntigravitySubagentLinks {
  private readonly invocations: { toolCallId: string; prompt: string }[] = [];
  private readonly seenInvocations = new Set<string>();
  private readonly parentByChild = new Map<string, string | null>();
  private readonly nullSenderByChild = new Map<string, string | null>();
  private readonly takenParents = new Set<string>();
  private readonly toolCalls = new Map<string, { name?: string; rawInput?: unknown; status?: string }>();

  constructor(private readonly readLaunch: (childConversationId: string) => AntigravitySubagentLaunch | null) {}

  get hasInvocations() {
    return this.invocations.length > 0;
  }

  note(update: acp.SessionUpdate) {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const prev = this.toolCalls.get(update.toolCallId);
    const name = (update as { name?: unknown }).name;
    const nextName = typeof name === "string" ? name : prev?.name;
    if (nextName !== undefined && !TRACKED_ANTIGRAVITY_TOOLS.has(nextName)) {
      this.toolCalls.delete(update.toolCallId);
      return;
    }
    const info: { name?: string; rawInput?: unknown; status?: string } = { ...prev };
    if (nextName !== undefined) info.name = nextName;
    if (update.rawInput !== undefined) info.rawInput = update.rawInput;
    if (typeof update.status === "string") info.status = update.status;
    if (info.name !== undefined || info.rawInput !== undefined || info.status !== undefined) {
      this.toolCalls.set(update.toolCallId, info);
    }
    if (info.name !== ANTIGRAVITY_SUBAGENT_TOOL || this.seenInvocations.has(update.toolCallId)) return;
    const prompt = promptOfInvokeSubagent({ ...update, rawInput: update.rawInput ?? info.rawInput });
    if (prompt === null) return;
    this.seenInvocations.add(update.toolCallId);
    this.invocations.push({ toolCallId: update.toolCallId, prompt });
  }

  toolCallInfo(toolCallId: string): { name?: string; rawInput?: unknown; status?: string } | undefined {
    return this.toolCalls.get(toolCallId);
  }

  /** Restores a pair already persisted in the log so older idle children cannot claim a new call with the same prompt. */
  restore(childConversationId: string, parentToolCallId: string) {
    this.takenParents.add(parentToolCallId);
    this.parentByChild.set(childConversationId, parentToolCallId);
    this.nullSenderByChild.delete(childConversationId);
    for (const [pendingChild, sender] of this.nullSenderByChild) {
      if (sender === childConversationId) {
        this.parentByChild.delete(pendingChild);
        this.nullSenderByChild.delete(pendingChild);
      }
    }
  }

  resolve(childConversationId: string, parentSessionId: string | null, opts?: { senderMayBeChild?: boolean }): string | null {
    if (this.parentByChild.has(childConversationId)) return this.parentByChild.get(childConversationId) ?? null;
    const launch = this.readLaunch(childConversationId);
    // Transcript line 1 may not have flushed on the first poll tick; retry instead of caching null permanently.
    if (!launch) return null;
    const senderIsParent = !parentSessionId || !launch.sender || launch.sender === parentSessionId;
    const senderIsChild = typeof launch.sender === "string" && this.parentByChild.get(launch.sender) != null;
    const freeCalls =
      senderIsParent || senderIsChild
        ? this.invocations.filter(({ toolCallId }) => {
            if (this.takenParents.has(toolCallId)) return false;
            const ownerSession = antigravitySessionOfCall(toolCallId);
            return senderIsChild ? ownerSession === launch.sender : ownerSession === null;
          })
        : [];
    const matched =
      freeCalls.find(({ prompt }) => prompt === launch.prompt) ??
      freeCalls.find(({ prompt }) => promptMatchesPrefix(prompt, launch.prompt));
    const parentToolCallId = matched?.toolCallId ?? null;
    if (parentToolCallId !== null) {
      this.restore(childConversationId, parentToolCallId);
    } else if (!senderIsParent && !senderIsChild && !opts?.senderMayBeChild) {
      this.parentByChild.set(childConversationId, null);
      this.nullSenderByChild.set(childConversationId, launch.sender);
    }
    return parentToolCallId;
  }

  annotate(update: acp.SessionUpdate, parentSessionId: string | null): acp.SessionUpdate {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return update;
    if (update._meta?.[ANTIGRAVITY_SUBAGENT_META_KEY]) return update;
    const childConversationId = antigravitySessionOfCall(update.toolCallId);
    if (!childConversationId) return update;
    const parentToolCallId = this.resolve(childConversationId, parentSessionId);
    if (!parentToolCallId) return update;
    return {
      ...update,
      _meta: {
        ...update._meta,
        [ANTIGRAVITY_SUBAGENT_META_KEY]: { id: childConversationId, parentToolCallId },
      },
    };
  }
}

interface TrackedChild {
  childSessionId: string | undefined;
  toolCallId: string;
  emitted: AntigravitySubagentStatus | null;
  seenRunning: boolean;
  minStepCountToSettle: number;
  lastStepCount: number;
}

/**
 * Turns polled `conversation_summaries.db` snapshots into deduplicated lifecycle transitions for each Antigravity
 * subagent tool call, guarding against startup and `send_message` resume races.
 */
export class AntigravitySubagentTracker {
  private readonly tracked = new Map<string, TrackedChild>();
  private readonly childToToolCall = new Map<string, string>();
  private readonly seededStatus = new Map<string, AntigravitySubagentStatus>();
  private readonly resumedRecipients = new Map<string, number>();
  private readonly killedRecipients = new Set<string>();

  seed(existingStatuses: Map<string, AntigravitySubagentStatus>) {
    for (const [toolCallId, status] of existingStatuses) {
      this.seededStatus.set(toolCallId, status);
    }
  }

  noteInvoked(toolCallId: string) {
    if (this.tracked.has(toolCallId)) return;
    const seeded = this.seededStatus.get(toolCallId) ?? null;
    this.tracked.set(toolCallId, {
      childSessionId: undefined,
      toolCallId,
      emitted: seeded,
      seenRunning: seeded === "running",
      minStepCountToSettle: INITIAL_MIN_STEP_COUNT_TO_SETTLE,
      lastStepCount: 0,
    });
  }

  hasActive(): boolean {
    if (this.resumedRecipients.size > 0) return true;
    for (const tracked of this.tracked.values()) {
      if (tracked.emitted === null || tracked.emitted === "running") return true;
    }
    return false;
  }

  /** Drops an invocation that failed before its child started, so it does not block steering forever. */
  noteFailed(toolCallId: string): void {
    const tracked = this.tracked.get(toolCallId);
    if (tracked && tracked.emitted === null && !tracked.seenRunning) {
      this.tracked.delete(toolCallId);
      if (tracked.childSessionId) this.childToToolCall.delete(tracked.childSessionId);
    }
  }

  /** `agy`'s `session/cancel` stops the whole descendant tree and leaves rows `IDLE` with `killed = 0`, so record `stopped` directly. */
  noteCancelled(): AntigravitySubagentTransition[] {
    this.resumedRecipients.clear();
    const transitions: AntigravitySubagentTransition[] = [];
    for (const tracked of this.tracked.values()) {
      if (tracked.emitted !== null && tracked.emitted !== "running") continue;
      tracked.emitted = "stopped";
      tracked.seenRunning = false;
      transitions.push({
        toolCallId: tracked.toolCallId,
        ...(tracked.childSessionId !== undefined && { childSessionId: tracked.childSessionId }),
        status: "stopped",
      });
    }
    return transitions;
  }

  /** A subagent no status came for by its turn's end shows how that turn ended, which a Stop in a later turn must not change. */
  noteTurnEnded() {
    this.resumedRecipients.clear();
    for (const tracked of this.tracked.values()) tracked.emitted ??= "completed";
  }

  noteSentMessage(recipientChildId: string) {
    const toolCallId = this.childToToolCall.get(recipientChildId);
    const tracked = toolCallId ? this.tracked.get(toolCallId) : undefined;
    if (tracked) {
      if (tracked.emitted === "killed") return;
      tracked.seenRunning = false;
      tracked.minStepCountToSettle = Math.max(INITIAL_MIN_STEP_COUNT_TO_SETTLE, tracked.lastStepCount + 2);
      tracked.emitted = null;
      return;
    }
    this.resumedRecipients.set(recipientChildId, 0);
  }

  noteManagedKill(rawInput: unknown): AntigravitySubagentTransition[] {
    const transitions: AntigravitySubagentTransition[] = [];
    const { Action, ConversationIds } = (rawInput ?? {}) as { Action?: unknown; ConversationIds?: unknown };
    if (Action === "kill" && Array.isArray(ConversationIds)) {
      for (const id of ConversationIds) {
        if (typeof id !== "string") continue;
        this.resumedRecipients.delete(id);
        const toolCallId = this.childToToolCall.get(id);
        const tracked = toolCallId ? this.tracked.get(toolCallId) : undefined;
        if (tracked) {
          if (tracked.emitted !== "completed" && tracked.emitted !== "killed") {
            tracked.emitted = "killed";
            tracked.seenRunning = false;
            transitions.push({
              toolCallId: tracked.toolCallId,
              ...(tracked.childSessionId !== undefined && { childSessionId: tracked.childSessionId }),
              status: "killed",
            });
          }
        } else {
          this.killedRecipients.add(id);
        }
      }
      return transitions;
    }
    if (Action === "kill_all") {
      this.resumedRecipients.clear();
      for (const tracked of this.tracked.values()) {
        if (tracked.emitted === null || tracked.emitted === "running") {
          tracked.emitted = "killed";
          tracked.seenRunning = false;
          transitions.push({
            toolCallId: tracked.toolCallId,
            ...(tracked.childSessionId !== undefined && { childSessionId: tracked.childSessionId }),
            status: "killed",
          });
        }
      }
    }
    return transitions;
  }

  /** Ages out unresolved `send_message` recipients even when `conversation_summaries.db` is missing or unreadable. */
  noteUnreadablePoll(opts: { turnEnded: boolean }) {
    this.pruneUnresolvedRecipients(opts);
  }

  private pruneUnresolvedRecipients(opts: { turnEnded: boolean }) {
    for (const [recipientId, misses] of this.resumedRecipients) {
      if (opts.turnEnded || misses + 1 >= MAX_UNRESOLVED_RESUMED_POLLS) {
        this.resumedRecipients.delete(recipientId);
      } else {
        this.resumedRecipients.set(recipientId, misses + 1);
      }
    }
  }

  reconcile(
    rows: AntigravitySubagentSummaryRow[],
    links: AntigravitySubagentLinks,
    parentSessionId: string,
    opts: { turnEnded: boolean },
  ): AntigravitySubagentTransition[] {
    const transitions: AntigravitySubagentTransition[] = [];
    for (const row of rows) {
      const toolCallId = links.resolve(row.conversationId, parentSessionId, {
        senderMayBeChild: row.parentConversationId !== parentSessionId,
      });
      if (!toolCallId) continue;
      let tracked = this.tracked.get(toolCallId);
      if (!tracked || tracked.childSessionId === undefined) {
        const current = tracked?.emitted ?? this.seededStatus.get(toolCallId) ?? null;
        const killed = this.killedRecipients.delete(row.conversationId);
        const resumed = this.resumedRecipients.delete(row.conversationId);
        const newlyKilled = killed && current !== "completed" && current !== "killed";
        const initialEmitted: AntigravitySubagentStatus | null = newlyKilled
          ? "killed"
          : resumed && current !== "killed"
            ? null
            : current;
        const settledOrResumed = resumed || initialEmitted === "completed" || initialEmitted === "stopped" || initialEmitted === "killed";
        tracked = {
          childSessionId: row.conversationId,
          toolCallId,
          emitted: initialEmitted,
          seenRunning: initialEmitted === "running",
          minStepCountToSettle: settledOrResumed
            ? Math.max(INITIAL_MIN_STEP_COUNT_TO_SETTLE, row.stepCount + 2)
            : INITIAL_MIN_STEP_COUNT_TO_SETTLE,
          lastStepCount: Math.max(tracked?.lastStepCount ?? 0, row.stepCount),
        };
        this.tracked.set(toolCallId, tracked);
        this.childToToolCall.set(row.conversationId, toolCallId);
        if (newlyKilled) {
          transitions.push({ toolCallId, childSessionId: row.conversationId, status: "killed" });
          continue;
        }
      } else {
        tracked.lastStepCount = Math.max(tracked.lastStepCount, row.stepCount);
      }

      const runState = classifyAntigravitySubagentRow(row);
      if (runState === null) continue;
      if (runState === "killed") {
        if (tracked.emitted !== "killed" && tracked.emitted !== "completed") {
          tracked.emitted = "killed";
          tracked.seenRunning = false;
          transitions.push({ toolCallId, childSessionId: row.conversationId, status: "killed" });
        }
        continue;
      }
      if (runState === "running") {
        if (tracked.emitted === "stopped" || tracked.emitted === "killed") continue;
        tracked.seenRunning = true;
        if (tracked.emitted === "completed" || (tracked.emitted === null && opts.turnEnded)) {
          tracked.emitted = "running";
          transitions.push({ toolCallId, childSessionId: row.conversationId, status: "running" });
        }
        continue;
      }
      const settled = tracked.seenRunning || row.stepCount >= tracked.minStepCountToSettle;
      if (settled && tracked.emitted !== "completed" && tracked.emitted !== "stopped" && tracked.emitted !== "killed") {
        tracked.emitted = "completed";
        tracked.seenRunning = false;
        transitions.push({ toolCallId, childSessionId: row.conversationId, status: "completed" });
      }
    }
    this.pruneUnresolvedRecipients(opts);
    return transitions;
  }
}
