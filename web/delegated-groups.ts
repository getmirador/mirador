import type { Conversation } from "../shared/model.ts";

/** The tasks one plugin's tools started from a conversation. */
export interface DelegatedGroup {
  plugin: string;
  tasks: Conversation[];
}

export const isFinishedDelegation = (task: Conversation) => Boolean(task.startedBy?.reply);

export const delegatedGroups = (tasks: Conversation[]): DelegatedGroup[] =>
  [...Map.groupBy(tasks, ({ startedBy }) => startedBy?.plugin ?? "")].map(([plugin, tasks]) => ({ plugin, tasks }));

/** A plugin's several tasks fold under a row of their own, which clears its finished ones. */
export const drawnAsGroup = ({ plugin, tasks }: DelegatedGroup) => tasks.length > 1 && plugin !== "";

/** Whether one button clears the finished tasks of all: with several to clear, unless the only group that has any clears its own. */
export function needsClearFinishedForAll(groups: DelegatedGroup[]) {
  const withFinished = groups.filter(({ tasks }) => tasks.some(isFinishedDelegation));
  const oneGroupClearsAll = withFinished.length === 1 && drawnAsGroup(withFinished[0]!);
  return !oneGroupClearsAll && withFinished.flatMap(({ tasks }) => tasks.filter(isFinishedDelegation)).length > 1;
}
