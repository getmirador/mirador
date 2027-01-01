import { afterEach, describe, expect, jest, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { isSchedulerFire, ScheduledTasks, type TimedUpdate } from "../host/scheduled-tasks.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** These three updates are what claude-agent-acp sent for a CronCreate call, as Mirador stored them. */
const started = (toolCallId: string, toolName: string) =>
  ({ sessionUpdate: "tool_call", toolCallId, title: toolName, kind: "other", status: "pending", content: [], _meta: { claudeCode: { toolName } } }) as acp.SessionUpdate;
const input = (toolCallId: string, rawInput: object) => ({ sessionUpdate: "tool_call_update", toolCallId, rawInput }) as acp.SessionUpdate;
const finished = (toolCallId: string, text: string, status: "completed" | "failed" = "completed") =>
  ({ sessionUpdate: "tool_call_update", toolCallId, status, content: [{ type: "content", content: { type: "text", text } }] }) as acp.SessionUpdate;

const CREATED = (id: string, schedule: string, expires = "30 days") =>
  `Scheduled recurring job ${id} (${schedule}). Next run: Dec 22 12:16pm. Session-only (not written to disk, dies when Claude exits). Auto-expires after ${expires}. Use CronDelete to cancel sooner.`;

/** What Claude Code 0.3.341 answered a CronCreate with `recurring: false`; a one-shot is a "task", where a recurring one is a "job". */
const ONE_SHOT_CREATED = (id: string, schedule: string) =>
  `Scheduled one-shot task ${id} (${schedule}). Next run: Jan 2 9:17am. Session-only (not written to disk, dies when Claude exits). It will fire once then auto-delete.`;

/** How claude-agent-acp describes the turn a fire starts: a wakeup's, or any other scheduled task's. */
const TASK_FIRE = "A scheduled task fired.";
const WAKEUP_FIRE = "A scheduled wakeup fired (set for 2026-12-22T11:18:30.000Z).";

/** What Claude Code 2.1.352 answered a ScheduleWakeup with: the delay it set, which is not quite the one asked for. */
const WAKEUP_SET = (seconds: number) =>
  `Next wakeup scheduled for 12:01:00 (in ${seconds}s). If you owe the user a status update this tick, write it now as ordinary response text; then end the turn.`;

function setup(start = new Date(2026, 11, 22, 12, 14).getTime(), timeZone?: string) {
  const clock = { now: start };
  const changed: string[] = [];
  const tasks = new ScheduledTasks({ changed: (conversationId) => changed.push(conversationId) }, () => clock.now, () => timeZone);
  /** Follows one tool call the way the host does, its updates in order. */
  const call = (conversationId: string, toolCallId: string, toolName: string, rawInput: object, result: string, status: "completed" | "failed" = "completed") =>
    [started(toolCallId, toolName), input(toolCallId, rawInput), finished(toolCallId, result, status)].map((update) => tasks.follow(conversationId, update));
  return { clock, changed, tasks, call };
}

afterEach(() => jest.useRealTimers());

describe("cron jobs", () => {
  test("CronCreate arms a recurring job when its result says it was scheduled, and CronDelete ends it", () => {
    const { tasks, call, clock } = setup();
    expect(call("c1", "t1", "CronCreate", { cron: "*/3 * * * *", prompt: "tick", recurring: true }, CREATED("d3056905", "Every 3 minutes"))).toEqual([false, false, true]);
    expect(tasks.in("c1")).toEqual([
      { id: "d3056905", kind: "cron", recurring: true, schedule: "Every 3 minutes", dueAt: null, expiresAt: clock.now + 30 * DAY, since: clock.now },
    ]);
    expect(tasks.in("c2")).toEqual([]);

    expect(call("c1", "t2", "CronDelete", { id: "d3056905" }, "Cancelled job d3056905.")).toEqual([false, false, true]);
    expect(tasks.in("c1")).toEqual([]);
  });

  test("a job lasts as long as the result says it does, a week when it says nothing", () => {
    const { tasks, call, clock } = setup();
    call("c1", "t1", "CronCreate", { cron: "*/2 * * * *", prompt: "tick" }, CREATED("aaaa1111", "Every 2 minutes", "7 days"));
    call("c1", "t2", "CronCreate", { cron: "*/2 * * * *", prompt: "tick" }, "Scheduled recurring job bbbb2222 (Every 2 minutes).");
    expect(tasks.in("c1").map(({ id, expiresAt }) => [id, (expiresAt! - clock.now) / DAY])).toEqual([
      ["aaaa1111", 7],
      ["bbbb2222", 7],
    ]);
  });

  test("a result that did not schedule anything arms nothing, and neither does a call that failed or one nobody saw begin", () => {
    const { tasks, call } = setup();
    const rateLimited = "claude-sonnet[1m] is temporarily unavailable (rate-limited), so auto mode cannot determine the safety of CronCreate right now.";
    expect(call("c1", "t1", "CronCreate", { cron: "*/2 * * * *", prompt: "tick" }, rateLimited)).toEqual([false, false, false]);
    expect(call("c1", "t2", "CronCreate", { cron: "*/2 * * * *", prompt: "tick" }, CREATED("cccc3333", "Every 2 minutes"), "failed")).toEqual([false, false, false]);
    expect(tasks.follow("c1", finished("t3", CREATED("dddd4444", "Every 2 minutes")))).toBe(false);
    expect(tasks.in("c1")).toEqual([]);
  });

  test("deleting a job that is not armed changes nothing, and another conversation's job stays", () => {
    const { tasks, call } = setup();
    call("c1", "t1", "CronCreate", { cron: "*/2 * * * *", prompt: "tick" }, CREATED("aaaa1111", "Every 2 minutes"));
    call("c2", "t2", "CronCreate", { cron: "*/2 * * * *", prompt: "tick" }, CREATED("bbbb2222", "Every 2 minutes"));
    expect(call("c1", "t3", "CronDelete", { id: "zzzz" }, "Cancelled job zzzz.")[2]).toBe(false);
    call("c1", "t4", "CronDelete", { id: "bbbb2222" }, "Cancelled job bbbb2222.");
    expect(tasks.in("c1").map(({ id }) => id)).toEqual(["aaaa1111"]);
    expect(tasks.in("c2").map(({ id }) => id)).toEqual(["bbbb2222"]);
  });

  test("a one-shot job is armed until its time, and the fire that follows takes it off, while a recurring one carries on", () => {
    const { tasks, call, clock } = setup(new Date(2026, 11, 22, 12, 14, 20).getTime());
    call("c1", "t1", "CronCreate", { cron: "30 14 * * *", prompt: "remind me", recurring: false }, ONE_SHOT_CREATED("eeee5555", "30 14 * * *"));
    call("c1", "t2", "CronCreate", { cron: "*/3 * * * *", prompt: "tick" }, CREATED("ffff6666", "Every 3 minutes"));
    const oneShot = tasks.in("c1")[0]!;
    expect(oneShot).toMatchObject({ id: "eeee5555", recurring: false, dueAt: new Date(2026, 11, 22, 14, 30).getTime() });
    expect(oneShot.expiresAt).toBe(oneShot.dueAt! + HOUR);

    expect(tasks.fired("c1", "turn-1", TASK_FIRE)).toBe(false);
    expect(tasks.in("c1")).toHaveLength(2);

    clock.now = oneShot.dueAt! + 2_000;
    expect(tasks.fired("c1", "turn-2", TASK_FIRE)).toBe(true);
    expect(tasks.in("c1").map(({ id }) => id)).toEqual(["ffff6666"]);
  });

  test("a fire up to 90 seconds before a one-shot's time takes it, as Claude Code runs one set for :00 or :30 that early", () => {
    const { tasks, call, clock } = setup(new Date(2026, 11, 22, 12, 14, 20).getTime());
    call("c1", "t1", "CronCreate", { cron: "30 14 * * *", prompt: "remind me", recurring: false }, ONE_SHOT_CREATED("eeee5555", "30 14 * * *"));
    clock.now = tasks.in("c1")[0]!.dueAt! - 90_000;
    expect(tasks.fired("c1", "turn-1", TASK_FIRE)).toBe(true);
    expect(tasks.in("c1")).toEqual([]);
  });

  test("a wakeup's fire leaves a one-shot job due at the same time, and a task's fire leaves the wakeup", () => {
    const { tasks, call, clock } = setup(new Date(2026, 11, 22, 12, 14, 20).getTime());
    call("c1", "t1", "CronCreate", { cron: "20 12 * * *", prompt: "remind me", recurring: false }, ONE_SHOT_CREATED("eeee5555", "20 12 * * *"));
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 300, prompt: "<<loop>>" }, WAKEUP_SET(340));
    clock.now = new Date(2026, 11, 22, 12, 20, 0).getTime();
    expect(tasks.fired("c1", "turn-1", WAKEUP_FIRE)).toBe(true);
    expect(tasks.in("c1").map(({ id }) => id)).toEqual(["eeee5555"]);

    call("c1", "w2", "ScheduleWakeup", { delaySeconds: 60, prompt: "<<loop>>" }, WAKEUP_SET(61));
    expect(tasks.fired("c1", "turn-2", TASK_FIRE)).toBe(true);
    expect(tasks.in("c1").map(({ id }) => id)).toEqual(["w2"]);
  });

  test("a one-shot's time is read in the agent's time zone", () => {
    const start = new Date("2027-01-01T10:00:00Z").getTime();
    const inTokyo = setup(start, "Asia/Tokyo");
    inTokyo.call("c1", "t1", "CronCreate", { cron: "17 9 2 2 *", prompt: "later", recurring: false }, ONE_SHOT_CREATED("3ffcc131", "17 9 2 2 *"));
    expect(inTokyo.tasks.in("c1")[0]!.dueAt).toBe(new Date("2027-02-02T00:17:00Z").getTime());
    const inUtc = setup(start, "UTC");
    inUtc.call("c1", "t1", "CronCreate", { cron: "17 9 2 2 *", prompt: "later", recurring: false }, ONE_SHOT_CREATED("3ffcc131", "17 9 2 2 *"));
    expect(inUtc.tasks.in("c1")[0]!.dueAt).toBe(new Date("2027-02-02T09:17:00Z").getTime());
  });

  test("a result in another language still arms the job, as the parser reads the id and not the words around it", () => {
    const { tasks, call } = setup();
    call("c1", "t1", "CronCreate", { cron: "*/3 * * * *", prompt: "tick" }, "Geplante wiederkehrende Aufgabe 0a1b2c3d (Alle 3 Minuten). Nächster Lauf: 22. Dez., 12:16.");
    expect(tasks.in("c1")).toMatchObject([{ id: "0a1b2c3d", schedule: "Alle 3 Minuten" }]);
  });

  test("a one-shot job whose expression the host cannot read goes at the next fire, or after a day", () => {
    const { tasks, call, clock } = setup();
    call("c1", "t1", "CronCreate", { cron: "@daily", prompt: "later", recurring: false }, ONE_SHOT_CREATED("a1a17777", "@daily"));
    expect(tasks.in("c1")[0]).toMatchObject({ dueAt: null, expiresAt: clock.now + DAY });
    expect(tasks.fired("c1", "turn-1", TASK_FIRE)).toBe(true);
    expect(tasks.in("c1")).toEqual([]);
  });
});

describe("wakeups", () => {
  test("ScheduleWakeup arms one for the delay its result says Claude Code set, and a wakeup's fire takes it off whenever it comes", () => {
    const { tasks, call, clock } = setup();
    expect(call("c1", "w1", "ScheduleWakeup", { delaySeconds: 900, prompt: "<<loop>>", reason: "watching CI" }, WAKEUP_SET(938))).toEqual([false, false, true]);
    expect(tasks.in("c1")).toEqual([{ id: "w1", kind: "wakeup", recurring: false, schedule: null, dueAt: clock.now + 938_000, expiresAt: clock.now + 938_000 + HOUR, since: clock.now }]);

    expect(tasks.fired("c1", "turn-1", TASK_FIRE), "a cron job's fire").toBe(false);
    clock.now += 800_000;
    expect(tasks.fired("c1", "turn-2", WAKEUP_FIRE), "early by the host's reckoning, but there is one wakeup").toBe(true);
    expect(tasks.in("c1")).toEqual([]);
  });

  test("without a delay in its result, a wakeup's delay is clamped to the 60 to 3600 seconds Claude Code allows", () => {
    const { tasks, call, clock } = setup();
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 7200, prompt: "<<loop>>" }, "ok");
    call("c2", "w2", "ScheduleWakeup", { delaySeconds: 10, prompt: "<<loop>>" }, "ok");
    expect(tasks.in("c1").map(({ dueAt }) => dueAt! - clock.now)).toEqual([3_600_000]);
    expect(tasks.in("c2").map(({ dueAt }) => dueAt! - clock.now)).toEqual([60_000]);

  });

  test("a second wakeup replaces the first, as Claude Code keeps one pending per session", () => {
    const { tasks, call, clock } = setup();
    call("c1", "t1", "CronCreate", { cron: "*/3 * * * *", prompt: "tick" }, CREATED("d3056905", "Every 3 minutes"));
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 600, prompt: "<<loop>>" }, "ok");
    call("c1", "w2", "ScheduleWakeup", { delaySeconds: 120, prompt: "<<loop>>" }, "ok");
    expect(tasks.in("c1").map(({ id, dueAt }) => [id, dueAt && dueAt - clock.now])).toEqual([["d3056905", null], ["w2", 120_000]]);
  });

  test("the wakeup a fired turn arms afresh stays, and the same fire seen again takes nothing more", () => {
    const { tasks, call, clock } = setup();
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 60, prompt: "<<loop>>" }, "ok");
    clock.now += 60_000;
    expect(tasks.fired("c1", "turn-1", WAKEUP_FIRE)).toBe(true);
    call("c1", "w2", "ScheduleWakeup", { delaySeconds: 60, prompt: "<<loop>>" }, "ok");
    expect(tasks.fired("c1", "turn-1", WAKEUP_FIRE)).toBe(false);
    expect(tasks.in("c1").map(({ id }) => id)).toEqual(["w2"]);
  });

  test("a fire that lands in a turn the agent already runs by itself, as a new description of its task, still counts", () => {
    const { tasks, call } = setup();
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 60, prompt: "<<loop>>" }, "ok");
    expect(tasks.fired("c1", "turn-1", TASK_FIRE)).toBe(false);
    expect(tasks.fired("c1", "turn-1", WAKEUP_FIRE)).toBe(true);
    expect(tasks.in("c1")).toEqual([]);
  });

  test("stopping the loop takes the wakeups off but leaves a cron job", () => {
    const { tasks, call } = setup();
    call("c1", "t1", "CronCreate", { cron: "*/3 * * * *", prompt: "tick" }, CREATED("b2b28888", "Every 3 minutes"));
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 600, prompt: "<<loop>>" }, "ok");
    expect(tasks.in("c1")).toHaveLength(2);
    expect(call("c1", "w2", "ScheduleWakeup", { stop: true }, "Loop ended.")[2]).toBe(true);
    expect(tasks.in("c1").map(({ id }) => id)).toEqual(["b2b28888"]);
  });
});

describe("running out of time and forgetting", () => {
  test("a task that ran out of time is gone from the list, and the timer tells the host", () => {
    jest.useFakeTimers({ now: new Date(2026, 11, 22, 12, 14).getTime() });
    const changed: string[] = [];
    const tasks = new ScheduledTasks({ changed: (conversationId) => changed.push(conversationId) });
    for (const update of [started("t1", "CronCreate"), input("t1", { cron: "*/3 * * * *", prompt: "tick" }), finished("t1", CREATED("c3c39999", "Every 3 minutes", "1 hour"))]) tasks.follow("c1", update);
    expect(tasks.in("c1")).toHaveLength(1);

    jest.advanceTimersByTime(59 * MINUTE);
    expect(changed).toEqual([]);
    jest.advanceTimersByTime(2 * MINUTE);
    expect(changed).toEqual(["c1"]);
    expect(tasks.in("c1")).toEqual([]);
  });

  test("a 30-day expiry waits through timers shorter than it, as a timer past 24 days would fire at once", () => {
    jest.useFakeTimers({ now: new Date(2026, 11, 22, 12, 14).getTime() });
    const changed: string[] = [];
    const tasks = new ScheduledTasks({ changed: (conversationId) => changed.push(conversationId) });
    for (const update of [started("t1", "CronCreate"), input("t1", { cron: "*/3 * * * *", prompt: "tick" }), finished("t1", CREATED("d4d40000", "Every 3 minutes"))]) tasks.follow("c1", update);
    jest.advanceTimersByTime(29 * DAY);
    expect(changed).toEqual([]);
    expect(tasks.in("c1")).toHaveLength(1);
    jest.advanceTimersByTime(2 * DAY);
    expect(changed).toEqual(["c1"]);
    expect(tasks.in("c1")).toEqual([]);
  });

  test("forgetting a conversation drops its tasks and the calls it was following, and says whether it had any", () => {
    const { tasks, call } = setup();
    call("c1", "t1", "CronCreate", { cron: "*/3 * * * *", prompt: "tick" }, CREATED("e5e51111", "Every 3 minutes"));
    tasks.follow("c1", started("t2", "CronCreate"));
    expect(tasks.forget("c1")).toBe(true);
    expect(tasks.forget("c1")).toBe(false);
    expect(tasks.in("c1")).toEqual([]);
    expect(tasks.follow("c1", finished("t2", CREATED("f6f62222", "Every 3 minutes")))).toBe(false);
    expect(tasks.in("c1")).toEqual([]);
  });

  test("other tool calls and other updates are none of its business", () => {
    const { tasks } = setup();
    expect(tasks.follow("c1", started("t1", "Bash"))).toBe(false);
    expect(tasks.follow("c1", finished("t1", "Scheduled recurring job a7a73333 (Every 3 minutes)."))).toBe(false);
    expect(tasks.follow("c1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } as acp.SessionUpdate)).toBe(false);
    expect(tasks.in("c1")).toEqual([]);
  });
});

describe("isSchedulerFire", () => {
  test("knows the causes claude-agent-acp names for a turn a schedule started", () => {
    expect(isSchedulerFire("A scheduled task fired.")).toBe(true);
    expect(isSchedulerFire("A scheduled wakeup fired.")).toBe(true);
    expect(isSchedulerFire("A scheduled wakeup fired (set for 2026-12-22T12:16:00.000Z).")).toBe(true);
    expect(isSchedulerFire("Claude Code started a turn without a prompt.")).toBe(false);
    expect(isSchedulerFire(undefined)).toBe(false);
  });
});

/** What Claude Code 2.1.352 listed, a row for each job and one for the wakeup pending. */
const LISTED = (...rows: string[]) => rows.join("\n");
const RECURRING_ROW = (id: string) => `${id} — Every 7 minutes (recurring) [session-only], next run Jan 1 11:42am: probe, ignore`;
const WAKEUP_ROW = (id: string) => `${id} — Once at 12:01 PM (one-shot) [session-only], next run Jan 1 12:01pm: probe, ignore`;

describe("CronList", () => {
  test("gives the wakeup pending the id it lists it by, so a CronDelete of that id takes it off", () => {
    const { tasks, call } = setup();
    call("c1", "t1", "CronCreate", { cron: "*/7 * * * *", prompt: "tick" }, CREATED("153836d2", "Every 7 minutes"));
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 1200, prompt: "<<loop>>" }, WAKEUP_SET(1223));
    call("c1", "l1", "CronList", {}, LISTED(RECURRING_ROW("153836d2"), WAKEUP_ROW("a1d5979e")));
    expect(tasks.in("c1").map(({ id, kind }) => [id, kind])).toEqual([["153836d2", "cron"], ["a1d5979e", "wakeup"]]);

    expect(call("c1", "d1", "CronDelete", { id: "a1d5979e" }, "Cancelled job a1d5979e.")[2]).toBe(true);
    expect(tasks.in("c1").map(({ id }) => id)).toEqual(["153836d2"]);
  });

  test("takes off what it no longer lists, all of it when it lists nothing", () => {
    const { tasks, call } = setup();
    call("c1", "t1", "CronCreate", { cron: "*/7 * * * *", prompt: "tick" }, CREATED("153836d2", "Every 7 minutes"));
    call("c1", "t2", "CronCreate", { cron: "*/3 * * * *", prompt: "tock" }, CREATED("d3056905", "Every 3 minutes"));
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 1200, prompt: "<<loop>>" }, WAKEUP_SET(1223));
    expect(call("c1", "l1", "CronList", {}, LISTED(RECURRING_ROW("153836d2")))[2]).toBe(true);
    expect(tasks.in("c1").map(({ id }) => id)).toEqual(["153836d2"]);
    expect(call("c1", "l2", "CronList", {}, "No scheduled jobs.")[2]).toBe(true);
    expect(tasks.in("c1")).toEqual([]);
  });

  test("knows the wakeup by being a one-shot nothing else is, however the list words its time", () => {
    const { tasks, call } = setup();
    call("c1", "t1", "CronCreate", { cron: "30 14 * * *", prompt: "later", recurring: false }, ONE_SHOT_CREATED("eeee5555", "30 14 * * *"));
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 1200, prompt: "<<loop>>" }, WAKEUP_SET(1223));
    call("c1", "l1", "CronList", {}, LISTED(
      "eeee5555 — Every day at 2:30 PM (one-shot) [session-only], next run Dec 22 2:30pm: later",
      "0f105241 — Every day at 12:35 PM (one-shot) [session-only], next run Dec 22 12:35pm: wake words",
    ));
    expect(tasks.in("c1").map(({ id, kind }) => [id, kind])).toEqual([["eeee5555", "cron"], ["0f105241", "wakeup"]]);
  });

  test("takes the row worded as a wakeup over a one-shot job the host never heard of", () => {
    const { tasks, call } = setup();
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 1200, prompt: "<<loop>>" }, WAKEUP_SET(1223));
    call("c1", "l1", "CronList", {}, LISTED("3ffcc131 — 17 9 2 2 * (one-shot) [session-only], next run Feb 2 9:17am: remind", WAKEUP_ROW("a1d5979e")));
    expect(tasks.in("c1").map(({ id, kind }) => [id, kind])).toEqual([["a1d5979e", "wakeup"]]);
  });

  test("takes no recurring job for the wakeup, whatever its prompt says", () => {
    const { tasks, call } = setup();
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 1200, prompt: "<<loop>>" }, WAKEUP_SET(1223));
    call("c1", "l1", "CronList", {}, LISTED("153836d2 — Every 7 minutes (recurring) [session-only], next run Dec 22 12:21pm: check the (one-shot) job"));
    expect(tasks.in("c1")).toEqual([]);
  });

  test("changes nothing when it lists what is armed, or says something it cannot read as a list", () => {
    const { tasks, call } = setup();
    call("c1", "t1", "CronCreate", { cron: "*/7 * * * *", prompt: "tick" }, CREATED("153836d2", "Every 7 minutes"));
    expect(call("c1", "l1", "CronList", {}, LISTED(RECURRING_ROW("153836d2")))[2]).toBe(false);
    expect(call("c1", "l2", "CronList", {}, "The scheduler is turned off.")[2]).toBe(false);
    expect(tasks.in("c1").map(({ id }) => id)).toEqual(["153836d2"]);
  });

  test("a CronDelete of an id nothing has fails, and takes nothing off", () => {
    const { tasks, call } = setup();
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 1200, prompt: "<<loop>>" }, WAKEUP_SET(1223));
    expect(call("c1", "d1", "CronDelete", { id: "deadbeef" }, "<tool_use_error>No scheduled job with id 'deadbeef'</tool_use_error>", "failed")[2]).toBe(false);
    expect(tasks.in("c1")).toHaveLength(1);
  });
});

describe("rebuild", () => {
  const timed = (at: number, ...updates: acp.SessionUpdate[]): TimedUpdate[] => updates.map((update) => ({ at, update }));
  const made = (at: number, toolCallId: string, toolName: string, rawInput: object, result: string) => timed(at, started(toolCallId, toolName), input(toolCallId, rawInput), finished(toolCallId, result));

  test("arms again the jobs a resumed session gets back, timed from when they were made: unexpired, still to run, not deleted, and no wakeup", () => {
    const now = new Date(2026, 11, 22, 12, 14).getTime();
    const { tasks, changed } = setup(now);
    const updates = [
      ...made(now - 10 * DAY, "t1", "CronCreate", { cron: "*/3 * * * *", prompt: "tick" }, CREATED("aaaa1111", "Every 3 minutes")),
      ...made(now - 40 * DAY, "t2", "CronCreate", { cron: "*/3 * * * *", prompt: "tick" }, CREATED("bbbb2222", "Every 3 minutes")),
      ...made(now - 2 * DAY, "t3", "CronCreate", { cron: "*/5 * * * *", prompt: "tock" }, CREATED("cccc3333", "Every 5 minutes")),
      ...made(now - DAY, "t4", "CronDelete", { id: "cccc3333" }, "Cancelled job cccc3333."),
      ...made(now - HOUR, "t5", "CronCreate", { cron: "30 14 * * *", prompt: "later", recurring: false }, ONE_SHOT_CREATED("dddd4444", "30 14 * * *")),
      ...made(now - 3 * HOUR, "t6", "CronCreate", { cron: "0 10 * * *", prompt: "earlier", recurring: false }, ONE_SHOT_CREATED("eeee5555", "0 10 * * *")),
      ...made(now - MINUTE, "w1", "ScheduleWakeup", { delaySeconds: 1200, prompt: "<<loop>>" }, WAKEUP_SET(1223)),
    ];
    expect(tasks.rebuild("c1", updates)).toBe(true);
    expect(tasks.in("c1").map(({ id, since }) => [id, (now - since) / HOUR])).toEqual([
      ["aaaa1111", 240],
      ["dddd4444", 1],
    ]);
    expect(tasks.in("c1")[0]!.expiresAt).toBe(now - 10 * DAY + 30 * DAY);
    expect(changed).toEqual([]);

    expect(tasks.rebuild("c1", updates), "the same calls again").toBe(false);
  });

  test("replaces what was armed before, as the process that armed it is gone", () => {
    const { tasks, call, clock } = setup();
    call("c1", "w1", "ScheduleWakeup", { delaySeconds: 1200, prompt: "<<loop>>" }, WAKEUP_SET(1223));
    expect(tasks.rebuild("c1", [])).toBe(true);
    expect(tasks.in("c1")).toEqual([]);
    expect(tasks.rebuild("c1", made(clock.now, "t1", "CronCreate", { cron: "*/3 * * * *", prompt: "tick" }, CREATED("aaaa1111", "Every 3 minutes")))).toBe(true);
    expect(tasks.in("c1").map(({ id }) => id)).toEqual(["aaaa1111"]);
  });
});
