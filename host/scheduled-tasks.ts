import type * as acp from "@agentclientprotocol/sdk/unstable";
import { nextCronFire } from "../shared/cron.ts";
import type { ScheduledTask } from "../shared/model.ts";

export interface ScheduledTaskEvents {
  /** A conversation's scheduled tasks changed because one ran out of time on its own. */
  changed(conversationId: string): void;
}

/** Claude Code's tools that arm, list or end its cron jobs and wakeups. */
export const SCHEDULING_TOOL_NAMES = ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"] as const;
const SCHEDULING_TOOLS = new Set<string>(SCHEDULING_TOOL_NAMES);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A recurring job whose result names no expiry is dropped after the shortest one Claude Code has been seen to give. */
const RECURRING_EXPIRY_UNSAID = 7 * DAY;
/** The agent's fire can wait for the end of a turn that runs when the job is due, so a one-shot is kept a while past its time. */
const FIRE_MAY_BE_LATE_BY = HOUR;
/** A one-shot cron job whose expression the host cannot read is dropped after this long, or at the next fire. */
const ONE_SHOT_TIME_UNKNOWN = DAY;
/** Claude Code clamps a wakeup's delay to this range of seconds, so an agent that asks for more or less gets a fire at the edge. */
const WAKEUP_DELAY_SECONDS = { least: 60, most: 3600 };
/** Claude Code runs a one-shot set for :00 or :30 up to 90 seconds early, so a task fire takes a one-shot due this soon. */
const ONE_SHOT_EARLY_BY = 2 * MINUTE;
/** A timer longer than this overflows setTimeout's 32 bits and fires at once. */
const LONGEST_TIMER = 6 * HOUR;

/** What the agent said a tool call did, whatever shape its adapter reports the result in. */
function resultTextOf(update: acp.ToolCallUpdate): string {
  const fromContent = (update.content ?? []).flatMap((item) => (item.type === "content" && item.content.type === "text" ? [item.content.text] : [])).join("\n");
  if (fromContent) return fromContent;
  const { rawOutput } = update;
  if (typeof rawOutput === "string") return rawOutput;
  if (Array.isArray(rawOutput)) return rawOutput.flatMap((block) => (typeof block?.text === "string" ? [block.text] : [])).join("\n");
  return "";
}

const toolNameOf = (update: { _meta?: { [key: string]: unknown } | null }) => {
  const { toolName } = (update._meta?.claudeCode ?? {}) as { toolName?: unknown };
  return typeof toolName === "string" ? toolName : null;
};

const inputOf = (rawInput: unknown): Record<string, unknown> => (typeof rawInput === "object" && rawInput !== null ? (rawInput as Record<string, unknown>) : {});

/** "Auto-expires after 30 days" in a CronCreate result, as milliseconds. */
function expiryIn(text: string): number | null {
  const found = /Auto-expires after (\d+) (hour|day)s?/i.exec(text);
  return found ? Number(found[1]) * (found[2]!.toLowerCase() === "hour" ? HOUR : DAY) : null;
}

/**
 * Whether an async task's description says Claude Code started its turn because a cron job or a wakeup fired:
 * claude-agent-acp says "A scheduled wakeup fired (set for …)." for a wakeup, and "A scheduled task fired." for any other
 * fire, a cron job's or the notice of jobs missed while the session was closed.
 */
export const isSchedulerFire = (description: string | undefined) => /^A scheduled (task|wakeup) fired/.test(description ?? "");

const isWakeupFire = (description: string) => description.startsWith("A scheduled wakeup fired");

/** "Next wakeup scheduled for 12:01:00 (in 1223s)": the delay Claude Code set, which it moves by up to a minute from the one asked for. */
const WAKEUP_SET = /\(in (\d+)s\)/;

/**
 * A CronList row: "153836d2 — Every 7 minutes (recurring) [session-only], next run …: <prompt>". A wakeup pending is a
 * one-shot row of its own, "a1d5979e — Once at 12:01 PM (one-shot) …" (Claude Code 2.1.352) or "… — Every day at 12:01 PM
 * (one-shot) …" (2.1.341), with an id its ScheduleWakeup result never named, which CronDelete takes too. With nothing
 * armed the list says "No scheduled jobs.".
 */
const LISTED_ROW = /^([0-9a-f]{8}) [—–-] (.*)$/;
const LISTED_NOTHING = /^No scheduled jobs\.?$/;
const isListedOneShot = (row: string) => /\((recurring|one-shot)\)/.exec(row)?.[1] === "one-shot";
const isWordedAsWakeup = (row: string) => row.startsWith("Once at ");

/** The rows a CronList result gives, by id, or null for a result this cannot read as a whole list. */
function listedRows(text: string): Map<string, string> | null {
  const trimmed = text.trim();
  if (LISTED_NOTHING.test(trimmed)) return new Map();
  const rows = new Map<string, string>();
  for (const line of trimmed.split("\n")) {
    const row = LISTED_ROW.exec(line.trim());
    if (row) rows.set(row[1]!, row[2]!);
  }
  return rows.size > 0 ? rows : null;
}

/** One of the agent's updates as the conversation stored it, with the time it came. */
export interface TimedUpdate {
  at: number;
  update: acp.SessionUpdate;
}

/**
 * A CronCreate result: Claude Code 0.3.341 says "Scheduled recurring job 95a4e5d2 (Every 5 minutes). Next run: …" and
 * "Scheduled one-shot task 3ffcc131 (17 9 2 1 *). Next run: …" (22 recurring results seen in Claude Code transcripts from
 * November and December 2026, one one-shot taken from a live call). The job id, eight hex digits, is read with the
 * schedule that follows it in parentheses, and not the words before them, which are English, so a reworded or translated
 * result still arms the job. A result with no such id arms nothing.
 */
const CRON_CREATED = /^[^\n]*?\b([0-9a-f]{8})\b(?: \(([^)]*)\))?/;

interface PendingCall {
  name: string;
  input: Record<string, unknown>;
}

/**
 * The cron jobs and wakeups Claude Code has armed in a conversation's agent process. Claude Code reports a fire as a
 * task only while its turn runs, and never says what is armed in between, so this follows the agent's own CronCreate,
 * CronDelete, CronList and ScheduleWakeup calls. What it armed stops with the agent process, so it lives in memory only;
 * but a session resumed gets back its cron jobs that are still to run, though no wakeup, which `rebuild` follows.
 */
export class ScheduledTasks {
  private readonly byConversation = new Map<string, Map<string, ScheduledTask>>();
  private readonly pending = new Map<string, PendingCall>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastFire = new Map<string, string>();

  constructor(
    private readonly events: ScheduledTaskEvents,
    private readonly now: () => number = Date.now,
    /** The IANA zone the conversation's agent reads cron expressions in; none for this computer's. */
    private readonly timeZoneOf: (conversationId: string) => string | undefined = () => undefined,
  ) {}

  /** The tasks that have not run out of time, oldest first. */
  in(conversationId: string): ScheduledTask[] {
    this.prune(conversationId);
    return [...(this.byConversation.get(conversationId)?.values() ?? [])];
  }

  /** Follows one tool call update of the agent's; whether the conversation's scheduled tasks changed because of it. */
  follow(conversationId: string, update: acp.SessionUpdate, at = this.now()): boolean {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return false;
    const key = `${conversationId}\0${update.toolCallId}`;
    const name = toolNameOf(update);
    if (name && SCHEDULING_TOOLS.has(name)) this.pending.set(key, { name, input: {} });
    const call = this.pending.get(key);
    if (!call) return false;
    if (update.rawInput !== undefined) call.input = inputOf(update.rawInput);
    if (update.status !== "completed" && update.status !== "failed") return false;
    this.pending.delete(key);
    return update.status === "completed" && this.finish(conversationId, update.toolCallId, call, resultTextOf(update), at);
  }

  /**
   * A resumed session: Claude Code brings back the cron jobs it had that have not expired and the one-shots still to run,
   * though no wakeup, so those are armed again from the session's own calls, each at the time it was made. Whether the
   * conversation's scheduled tasks changed.
   */
  rebuild(conversationId: string, updates: TimedUpdate[]): boolean {
    const before = JSON.stringify(this.in(conversationId));
    this.forget(conversationId);
    for (const { at, update } of updates) this.follow(conversationId, update, at);
    const now = this.now();
    this.remove(conversationId, (task) => task.kind === "wakeup" || (!task.recurring && (task.dueAt === null || task.dueAt <= now)));
    return JSON.stringify(this.in(conversationId)) !== before;
  }

  /**
   * The agent started a turn because a schedule fired, as `description` says: a wakeup fire was the one wakeup pending,
   * whenever the host thought it due, and a task fire a one-shot job due about now. A fire that lands in a turn the agent
   * already runs by itself comes as a new description of that turn's task, so a fire is told apart by both.
   */
  fired(conversationId: string, firing: string, description: string): boolean {
    const fire = `${firing}\0${description}`;
    if (this.lastFire.get(conversationId) === fire) return false;
    this.lastFire.set(conversationId, fire);
    if (isWakeupFire(description)) return this.remove(conversationId, (task) => task.kind === "wakeup");
    const due = this.now() + ONE_SHOT_EARLY_BY;
    return this.remove(conversationId, (task) => task.kind === "cron" && !task.recurring && (task.dueAt === null || task.dueAt <= due));
  }

  /** The agent process is gone, and what it armed with it. */
  forget(conversationId: string): boolean {
    const changed = (this.byConversation.get(conversationId)?.size ?? 0) > 0;
    this.byConversation.delete(conversationId);
    this.lastFire.delete(conversationId);
    for (const key of this.pending.keys()) if (key.startsWith(`${conversationId}\0`)) this.pending.delete(key);
    clearTimeout(this.timers.get(conversationId));
    this.timers.delete(conversationId);
    return changed;
  }

  private finish(conversationId: string, toolCallId: string, { name, input }: PendingCall, text: string, at: number): boolean {
    if (name === "CronDelete") return typeof input.id === "string" && this.remove(conversationId, (task) => task.id === input.id);
    if (name === "CronList") return this.reconcile(conversationId, text);
    if (name === "ScheduleWakeup") {
      if (input.stop === true) return this.remove(conversationId, (task) => task.kind === "wakeup");
      const set = WAKEUP_SET.exec(text);
      const delaySeconds = set ? Number(set[1]) : typeof input.delaySeconds === "number" ? Math.min(Math.max(input.delaySeconds, WAKEUP_DELAY_SECONDS.least), WAKEUP_DELAY_SECONDS.most) : null;
      if (delaySeconds === null) return false;
      const dueAt = at + delaySeconds * 1000;
      return this.add(conversationId, { id: toolCallId, kind: "wakeup", recurring: false, schedule: null, dueAt, expiresAt: dueAt + FIRE_MAY_BE_LATE_BY, since: at });
    }
    const created = CRON_CREATED.exec(text);
    if (!created) return false;
    const recurring = input.recurring !== false;
    const dueAt = recurring || typeof input.cron !== "string" ? null : (nextCronFire(input.cron, new Date(at), this.timeZoneOf(conversationId))?.getTime() ?? null);
    const expiresAt = recurring ? at + (expiryIn(text) ?? RECURRING_EXPIRY_UNSAID) : dueAt === null ? at + ONE_SHOT_TIME_UNKNOWN : dueAt + FIRE_MAY_BE_LATE_BY;
    return this.add(conversationId, { id: created[1]!, kind: "cron", recurring, schedule: created[2] ?? null, dueAt, expiresAt, since: at });
  }

  private add(conversationId: string, task: ScheduledTask): boolean {
    const tasks = this.byConversation.get(conversationId) ?? new Map<string, ScheduledTask>();
    this.byConversation.set(conversationId, tasks);
    // Claude Code keeps one pending wakeup per session, so a new one replaces the one before it.
    if (task.kind === "wakeup") for (const [id, other] of tasks) if (other.kind === "wakeup") tasks.delete(id);
    tasks.set(task.id, task);
    this.settle(conversationId);
    return true;
  }

  /**
   * A CronList result is the whole of what is armed: a job it leaves out is gone, and the wakeup pending takes the id the
   * list gives it, which a CronDelete can name. One it shows that the host did not know of stays unknown.
   */
  private reconcile(conversationId: string, text: string): boolean {
    const rows = listedRows(text);
    const tasks = this.byConversation.get(conversationId);
    if (!rows || !tasks) return false;
    const unknownOneShots = [...rows].filter(([id, row]) => isListedOneShot(row) && tasks.get(id)?.kind !== "cron");
    const listedWakeupId = (unknownOneShots.find(([, row]) => isWordedAsWakeup(row)) ?? unknownOneShots[0])?.[0];
    const before = JSON.stringify([...tasks.values()]);
    for (const [id, task] of [...tasks]) {
      if (task.kind === "cron") {
        if (!rows.has(id)) tasks.delete(id);
        continue;
      }
      tasks.delete(id);
      if (listedWakeupId) tasks.set(listedWakeupId, { ...task, id: listedWakeupId });
    }
    this.settle(conversationId);
    return JSON.stringify([...(this.byConversation.get(conversationId)?.values() ?? [])]) !== before;
  }

  private remove(conversationId: string, matches: (task: ScheduledTask) => boolean): boolean {
    const tasks = this.byConversation.get(conversationId);
    if (!tasks) return false;
    let changed = false;
    for (const [id, task] of tasks) {
      if (!matches(task)) continue;
      tasks.delete(id);
      changed = true;
    }
    if (changed) this.settle(conversationId);
    return changed;
  }

  /** Drops the tasks that ran out of time; whether any went. */
  private prune(conversationId: string): boolean {
    const tasks = this.byConversation.get(conversationId);
    if (!tasks) return false;
    const at = this.now();
    let changed = false;
    for (const [id, task] of tasks) {
      if (task.expiresAt === null || task.expiresAt > at) continue;
      tasks.delete(id);
      changed = true;
    }
    if (changed) this.settle(conversationId);
    return changed;
  }

  /** Forgets an empty conversation, and has the timer wake the host when the next task runs out of time. */
  private settle(conversationId: string) {
    clearTimeout(this.timers.get(conversationId));
    this.timers.delete(conversationId);
    const tasks = this.byConversation.get(conversationId);
    if (!tasks || tasks.size === 0) return void this.byConversation.delete(conversationId);
    const next = Math.min(...[...tasks.values()].map((task) => task.expiresAt ?? Infinity));
    if (next === Infinity) return;
    const timer = setTimeout(() => {
      this.timers.delete(conversationId);
      if (this.prune(conversationId)) this.events.changed(conversationId);
      else this.settle(conversationId);
    }, Math.min(Math.max(next - this.now(), 0) + 50, LONGEST_TIMER));
    timer.unref();
    this.timers.set(conversationId, timer);
  }
}
