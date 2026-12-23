export interface BarTab {
  key: string;
  /** Beside what the conversation itself has, such as its changes: a file, an app or a plugin's tab. */
  isTool: boolean;
}

export const FOLDS = { none: 0, popOut: 1, pageTools: 2, ownTabs: 3, openTab: 4 };

export interface BarFold {
  level: number;
  /** The tabs that are in the menu of other tabs rather than on the bar. */
  foldedTabs: string[];
}

/** What leaves the bar as it narrows, step by step: the pop-out button, the tools from the last one, Point and ask, the arrows and the conversation's own tabs, and the open tab only at the end. */
export function foldSteps(tabs: BarTab[], openKey: string | null): BarFold[] {
  const keysOf = (some: BarTab[]) => some.map(({ key }) => key);
  const closed = tabs.filter(({ key }) => key !== openKey);
  const closedTools = keysOf(closed.filter(({ isTool }) => isTool));
  return [
    { level: FOLDS.none, foldedTabs: [] },
    { level: FOLDS.popOut, foldedTabs: [] },
    ...closedTools.map((_, index) => ({ level: FOLDS.popOut, foldedTabs: closedTools.slice(closedTools.length - 1 - index) })),
    { level: FOLDS.pageTools, foldedTabs: closedTools },
    { level: FOLDS.ownTabs, foldedTabs: keysOf(closed) },
    { level: FOLDS.openTab, foldedTabs: keysOf(tabs) },
  ];
}
