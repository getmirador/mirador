import { describe, expect, test } from "bun:test";
import { restsWithAllItHolds } from "../shared/deleting-together.ts";
import type { Conversation, ScheduledTask } from "../shared/model.ts";
import { runningBackgroundTasksHint, scheduledTasksHint } from "../web/background-work.ts";

const cron = (schedule: string | null): Pick<ScheduledTask, "kind" | "schedule" | "dueAt"> => ({ kind: "cron", schedule, dueAt: null });

describe("runningBackgroundTasksHint", () => {
  test("names a lone task by the first line of its description, cut short", () => {
    expect(runningBackgroundTasksHint([{ description: "A scheduled task fired." }])).toBe("Working in the background: A scheduled task fired.");
    expect(runningBackgroundTasksHint([{ description: "cd /work\nbun probe.ts" }])).toBe("Working in the background: cd /work");
    expect(runningBackgroundTasksHint([{ description: "x".repeat(200) }])).toBe(`Working in the background: ${"x".repeat(79)}…`);
  });

  test("counts several tasks instead", () => {
    expect(runningBackgroundTasksHint([{ description: "a" }, { description: "b" }])).toBe("Working in the background: 2 tasks are running.");
  });
});

describe("scheduledTasksHint", () => {
  test("says what each cron job runs on, and when a wakeup is due, a line for each", () => {
    const due = new Date(2026, 11, 22, 14, 5).getTime();
    const lines = scheduledTasksHint([cron("Every 3 minutes"), cron(null), { kind: "wakeup", schedule: null, dueAt: due }]).split("\n");
    expect(lines.slice(0, 2)).toEqual(["Waiting for a scheduled task (Every 3 minutes): the agent wakes by itself.", "Waiting for a scheduled task: the agent wakes by itself."]);
    expect(lines[2]).toMatch(/^Waiting for a scheduled wakeup at .*(14:05|2:05).*: the agent carries on then\.$/);
  });

  test("says when a one-shot job runs rather than its cron expression, with the day when that is not today", () => {
    const later = new Date(2030, 1, 2, 9, 17).getTime();
    const hint = scheduledTasksHint([{ kind: "cron", schedule: "17 9 2 2 *", dueAt: later }]);
    expect(hint).toMatch(/^Waiting for a scheduled task at Feb 2 .*09:17.*: the agent wakes by itself\.$/);
    expect(hint).not.toContain("17 9 2 2 *");
  });
});

describe("deleting conversations together", () => {
  const resting: Pick<Conversation, "status" | "waitingFor" | "reminder" | "jobWaits" | "openInTerminal" | "asyncTasks" | "scheduledTasks"> = {
    status: "idle",
    waitingFor: null,
    jobWaits: [],
    openInTerminal: null,
    asyncTasks: [],
    scheduledTasks: [],
  };
  const armed: ScheduledTask = { id: "d3056905", kind: "cron", recurring: true, schedule: "Every 3 minutes", dueAt: null, expiresAt: null, since: 1 };

  test("leaves out a conversation whose agent armed a cron job or a wakeup, as it still works on its own", () => {
    expect(restsWithAllItHolds(resting, () => [])).toBe(true);
    expect(restsWithAllItHolds({ ...resting, scheduledTasks: [armed] }, () => [])).toBe(false);
  });

  test("and one that holds such a conversation", () => {
    const holder = { ...resting, id: "holder" };
    const held = { ...resting, id: "held", scheduledTasks: [armed] };
    expect(restsWithAllItHolds(holder, (c) => (c === holder ? [held] : []))).toBe(false);
  });
});
