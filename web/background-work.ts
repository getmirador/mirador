import type { AsyncTask, ScheduledTask } from "../shared/model.ts";
import { locale, t } from "./i18n/index.ts";
import { formatClockTime } from "./timestamps.ts";

const words = t.shell.sidebar;

const LONGEST_DESCRIPTION = 80;

/** A task's description is often a whole command: its first line, cut short. */
function shortened(description: string) {
  const first = description.split("\n", 1)[0]!.trim();
  return first.length > LONGEST_DESCRIPTION ? `${first.slice(0, LONGEST_DESCRIPTION - 1)}…` : first;
}

/** What the sidebar says of a conversation whose agent has background tasks running, though its turn ended. */
export const runningBackgroundTasksHint = (tasks: Pick<AsyncTask, "description">[]) =>
  tasks.length === 1 ? words.backgroundTaskRunning(shortened(tasks[0]!.description)) : words.backgroundTasksRunning(tasks.length);

const dayOfMonth = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });

/** The time, with its day unless that is today. */
const dayAndTime = (at: number) => (new Date(at).toDateString() === new Date().toDateString() ? formatClockTime(at) : `${dayOfMonth.format(at)} ${formatClockTime(at)}`);

function scheduledTaskHint(task: Pick<ScheduledTask, "kind" | "schedule" | "dueAt">) {
  if (task.dueAt === null) return words.waitingForScheduledTask(task.schedule);
  return task.kind === "wakeup" ? words.waitingForWakeup(formatClockTime(task.dueAt)) : words.waitingForScheduledTaskAt(dayAndTime(task.dueAt));
}

/** What the sidebar says of a conversation whose agent armed cron jobs or wakeups, a line for each: a one-shot by its time, as its expression reads badly. */
export const scheduledTasksHint = (tasks: Pick<ScheduledTask, "kind" | "schedule" | "dueAt">[]) => tasks.map(scheduledTaskHint).join("\n");
