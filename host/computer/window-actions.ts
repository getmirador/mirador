export const WINDOW_ACTIONS = ["click", "double_click", "right_click", "type", "set_value", "press", "scroll", "drag", "menu"] as const;

/** What an agent asks to do in a window. */
export interface WindowAction {
  action: (typeof WINDOW_ACTIONS)[number];
  element?: string;
  x?: number;
  y?: number;
  to_x?: number;
  to_y?: number;
  text?: string;
  keys?: string;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  menu?: string[];
}

export interface DriverCall {
  tool: string;
  args: Record<string, unknown>;
}

export class ActionProblem extends Error {}

const defined = (args: Record<string, unknown>) => Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));

/** An element or a point of the window's last screenshot, never both, as the driver would pick one by itself. */
function placeOf({ element, x, y }: WindowAction): Record<string, unknown> {
  if (element !== undefined) {
    if (x !== undefined || y !== undefined) throw new ActionProblem("Give element, or x and y, not both.");
    return { element_token: element };
  }
  if ((x === undefined) !== (y === undefined)) throw new ActionProblem("Give both x and y.");
  return defined({ x, y });
}

function placeNeeded(action: WindowAction) {
  const place = placeOf(action);
  if (Object.keys(place).length === 0) throw new ActionProblem(`${action.action} needs an element, or x and y from the window's last screenshot.`);
  return place;
}

function given<T>(value: T | undefined, action: WindowAction, field: string): T {
  if (value === undefined) throw new ActionProblem(`${action.action} needs ${field}.`);
  return value;
}

/** "cmd+shift+s" as its keys; a plus sign itself is written "plus". */
function keysOf(action: WindowAction) {
  const keys = given(action.keys, action, "keys").split("+").map((key) => key.trim().toLowerCase());
  if (keys.some((key) => key === "")) throw new ActionProblem('Write keys joined with "+", such as "return" or "cmd+s", and the plus sign itself as "plus".');
  return keys;
}

function pressing(action: WindowAction): DriverCall {
  const keys = keysOf(action);
  return keys.length === 1 ? { tool: "press_key", args: { key: keys[0], ...placeOf(action) } } : { tool: "hotkey", args: { keys, ...placeOf(action) } };
}

function assertNoElement(action: WindowAction, instead: string) {
  if (action.element !== undefined) throw new ActionProblem(`${action.action} takes ${instead}, not an element.`);
}

function dragging(action: WindowAction): DriverCall {
  assertNoElement(action, "x, y, to_x and to_y");
  const { x, y, to_x, to_y } = action;
  if ([x, y, to_x, to_y].includes(undefined)) throw new ActionProblem("drag needs x, y, to_x and to_y from the window's last screenshot.");
  return { tool: "drag", args: { from_x: x, from_y: y, to_x, to_y } };
}

function choosingFromMenu(action: WindowAction): DriverCall {
  assertNoElement(action, "menu labels");
  return { tool: "invoke_menu", args: { path: given(action.menu, action, "menu, the labels from the menu bar down to the item") } };
}

/** Built field by field: the driver takes more than an agent may use, such as acting on the whole screen or writing a screenshot to a file. */
export function driverCallFor(action: WindowAction): DriverCall {
  switch (action.action) {
    case "click":
    case "double_click":
    case "right_click":
      return { tool: action.action, args: placeNeeded(action) };
    case "type":
      return { tool: "type_text", args: { text: given(action.text, action, "text"), literal: true, ...placeOf(action) } };
    case "set_value":
      return { tool: "set_value", args: { value: given(action.text, action, "text"), element_token: given(action.element, action, "an element"), ...placeOf(action) } };
    case "press":
      return pressing(action);
    case "scroll":
      return { tool: "scroll", args: defined({ direction: given(action.direction, action, "a direction"), amount: action.amount, ...placeOf(action) }) };
    case "drag":
      return dragging(action);
    case "menu":
      return choosingFromMenu(action);
  }
}

/** The driver's words name its own tools and arguments, which an agent has under other names. */
const AGENTS_WORDS: [RegExp, string][] = [
  [/\bget_window_state(\([^)]*\))?/g, "computer_look"],
  [/\blist_windows(\([^)]*\))?/g, "computer_apps"],
  [/\bdelivery_mode ?: ?"?foreground"?/g, "foreground: true"],
  [/\belement_token(s?)\b/g, "element$1"],
  [/\bwindow_id\b/g, "window"],
];

export const inAgentsWords = (text: string) => AGENTS_WORDS.reduce((worded, [drivers, agents]) => worded.replaceAll(drivers, agents), text);
