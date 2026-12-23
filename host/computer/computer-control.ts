import type { ComputerLeave } from "../../shared/computer.ts";
import type { ComputerRequest } from "../../shared/model.ts";
import { displayAwakeCommand, holdAwakeWithSystemCommand, KeepAwakeHold, type HoldAwake } from "../keep-awake.ts";
import type { CallOptions, DriverResult } from "./computer-driver.ts";
import { appOfListed, appOfWindow, appsMeant, isMiradors, isSameListing, isWindowOf, isWorkWindow, reachOf, type DesktopApp, type DesktopWindow, type ListedApp } from "./desktop-apps.ts";
import { ActionProblem, driverCallFor, inAgentsWords, type WindowAction } from "./window-actions.ts";

/**
 * Agents' APIs shrink a larger screenshot by themselves, and the points an agent then reads off it would miss: Claude's
 * limits, which are the tightest, are this many pixels in all and on the longer side.
 */
const SCREENSHOT_PIXELS = 1_150_000;
const SCREENSHOT_LONGEST_SIDE = 1_568;
const REMEMBERED_SNAPSHOTS = 500;
const ACTION_TIMEOUT_MS = 60_000;
const NEW_WINDOW_WAIT_MS = 5_000;
const NEW_WINDOW_POLL_MS = 250;
const NAMES_SUGGESTED = 10;
const SWITCHED_OFF = "Computer control is off in Mirador's settings.";

export type ComputerAnswer = ComputerLeave | "denied" | "withdrawn";

/** The conversations' side: asking the user, and what they allowed. */
export interface ComputerPermissions {
  /** Why the conversation's agent may not use the computer at all, for the agent, or null. */
  refusal(conversationId: string): string | null;
  /** Whether the conversation's own switch allows it without asking. */
  allowsWithoutAsking(conversationId: string, request: ComputerRequest): boolean;
  ask(conversationId: string, request: ComputerRequest): Promise<ComputerAnswer>;
  /** What the user allowed for the whole conversation, as `allow` was given it. */
  allowed(conversationId: string): string[];
  allow(conversationId: string, what: string): void;
}

export interface Driver {
  call(tool: string, args?: Record<string, unknown>, options?: CallOptions): Promise<DriverResult>;
  endSession(session: string): Promise<void>;
}

export interface ComputerControlOptions {
  driver: Driver;
  permissions: ComputerPermissions;
  /** Whether the owner set computer control up on this computer and has it on. */
  isOn: () => boolean;
  platform?: NodeJS.Platform;
  newWindowWaitMs?: number;
  holdDisplayAwake?: HoldAwake;
}

export interface CallerLimits {
  /** How long the agent waits for a tool's result, where it gives up sooner than a person may answer. */
  askWaitMs?: number;
}

export interface Look {
  query?: string;
  changesOnly?: boolean;
  screenshot?: boolean;
}

export interface ComputerResult {
  text: string;
  images: DriverResult["images"];
}

/** What the agent is told instead of a result. */
export class ComputerRefused extends Error {}

/** What a conversation's agent does on the computer until its turn ends; a call keeps to the work it began in, so none outlives its turn. */
interface Work {
  conversationId: string;
  stop: AbortController;
  /** The driver's name for this work: one that ended can't be used again. */
  session: string;
  /** What the user allowed for less than the conversation. */
  leaves: Map<string, "once" | "turn">;
  /** Permission cards this turn is currently waiting on, during which the display may sleep. */
  waitingForUser: number;
}

interface FoundWindow {
  window: DesktopWindow;
  app: DesktopApp;
}

interface FoundApp extends DesktopApp {
  /** Every process and shortcut the system lists as this app. */
  listings: ListedApp[];
}

const controlling = (app: DesktopApp) => app.key;

const leaveFor = (app: DesktopApp, wants: ComputerRequest["wants"]) => (wants === "control" ? controlling(app) : `foreground:${app.key}`);

const textOnly = (text: string): ComputerResult => ({ text, images: [] });

const windowLine = ({ window_id, title, bounds }: DesktopWindow) => `  window ${window_id}: ${title ? `"${title}"` : "untitled"}, ${bounds.width}×${bounds.height}`;

const countOf = (windows: unknown[]) => `${windows.length} ${windows.length === 1 ? "window" : "windows"}`;

/** The longest side a screenshot of the window may have for the agent to see it as it was taken. */
export function longestSideFor({ width, height }: Pick<DesktopWindow["bounds"], "width" | "height">) {
  const [short, long] = [Math.min(width, height), Math.max(width, height)];
  return Math.floor(Math.min(SCREENSHOT_LONGEST_SIDE, Math.sqrt((SCREENSHOT_PIXELS * long) / Math.max(short, 1))));
}

/**
 * The computer as an agent may use it: every call finds out afresh whose window it is about, and works only in an app
 * the user allowed in that conversation. A guard against mistakes: an agent with a shell of its own can run the driver itself.
 */
export class ComputerControl {
  private readonly work = new Map<string, Work>();
  /** Which window each snapshot is of: an element's name alone would reach any window the driver ever showed. */
  private readonly snapshots = new Map<string, { session: string; windowId: number }>();
  private readonly displayAwake: KeepAwakeHold;
  private sessionsStarted = 0;

  constructor(private readonly options: ComputerControlOptions) {
    this.displayAwake = new KeepAwakeHold(
      "while-working",
      options.holdDisplayAwake ?? holdAwakeWithSystemCommand(displayAwakeCommand(this.platform, process.pid)),
    );
  }

  isOn() {
    return this.options.isOn();
  }

  async apps(conversationId: string): Promise<ComputerResult> {
    const work = this.workFor(conversationId);
    const byApp = Map.groupBy(await this.foundWindows(work), ({ app }) => app.key);
    const shown = [...byApp.values()].map((windows) => this.describeApp(work, windows));
    return textOnly(shown.length > 0 ? shown.join("\n") : "No app has a window open. Open one with computer_open.");
  }

  async open(conversationId: string, asked: string, limits: CallerLimits = {}): Promise<ComputerResult> {
    const work = this.workFor(conversationId);
    const app = await this.appMeant(work, asked);
    if (isMiradors(app)) throw new ComputerRefused("Mirador's own windows can't be controlled.");
    await this.letIn(work, app, "control", limits);
    const open = await this.windowsOf(work, app);
    const windows = open.length > 0 ? open : await this.launch(work, app);
    if (windows.length === 0) return textOnly(`${app.name} was started, but no window of it shows yet. Look for it with computer_apps in a moment.`);
    if (this.isAllowedByUser(work, controlling(app))) windows.forEach(({ app: owner }) => this.options.permissions.allow(conversationId, controlling(owner)));
    return textOnly([`${app.name}:`, ...windows.map(({ window }) => windowLine(window))].join("\n"));
  }

  async look(conversationId: string, windowId: number, { query, changesOnly = false, screenshot = true }: Look = {}, limits: CallerLimits = {}): Promise<ComputerResult> {
    const work = this.workFor(conversationId);
    const { window, app } = await this.allowedWindow(work, windowId, "control", limits);
    const seen = await this.call(work, "get_window_state", {
      pid: window.pid,
      window_id: windowId,
      session: work.session,
      max_image_dimension: longestSideFor(window.bounds),
      ...(this.platform === "darwin" && screenshot && { screenshot_format: "jpeg" }),
      ...(!screenshot && { include_screenshot: false }),
      ...(query && { query }),
      ...(changesOnly && { since: "latest" }),
    });
    if (seen.isError) throw new ComputerRefused(await this.whyNotDone(work, seen));
    const { snapshot_id: snapshot, screenshot_width: width, screenshot_height: height } = seen.data;
    if (typeof snapshot === "string") this.rememberSnapshot(snapshot, { session: work.session, windowId });
    const missing = screenshot && seen.images.length === 0 ? await this.missingGrants(work) : null;
    const size = seen.images.length > 0 && width && height ? `, screenshot ${width}×${height}` : "";
    const heading = `${app.name}, window ${windowId}${window.title ? ` "${window.title}"` : ""}${size}`;
    return { text: [heading, missing, inAgentsWords(seen.text)].filter(Boolean).join("\n"), images: seen.images };
  }

  async act(conversationId: string, windowId: number, action: WindowAction, { foreground = false }: { foreground?: boolean } = {}, limits: CallerLimits = {}): Promise<ComputerResult> {
    const work = this.workFor(conversationId);
    const { tool, args } = driverCall(action);
    const { window, app } = await this.allowedWindow(work, windowId, foreground ? "foreground" : "control", limits);
    if (action.element !== undefined) this.assertOfWindow(action.element, work, windowId);
    const isBoundByElement = args.element_token !== undefined;
    const done = await this.call(work, tool, {
      ...args,
      session: work.session,
      ...(!isBoundByElement && { pid: window.pid }),
      ...((!isBoundByElement || foreground) && { window_id: windowId }),
      ...(foreground && { delivery_mode: "foreground" }),
    });
    if (done.isError) throw new ComputerRefused(await this.whyNotDone(work, done));
    const summary = typeof done.data.summary === "string" ? done.data.summary : done.text;
    return textOnly(`${app.name}: ${inAgentsWords(summary)}${done.data.effect === "unverifiable" ? " Nothing confirmed it: look at the window before doing it again." : ""}`);
  }

  /** The turn ended or was stopped, or computer control was switched off: what is under way stops, and what was allowed for the turn alone is over. */
  workOver(conversationId: string) {
    const work = this.work.get(conversationId);
    if (!work) return;
    this.work.delete(conversationId);
    this.syncDisplayAwake();
    [...this.snapshots].filter(([, { session }]) => session === work.session).forEach(([snapshot]) => this.snapshots.delete(snapshot));
    work.stop.abort(new ComputerRefused(this.options.isOn() ? "The turn ended, and the work on the computer with it." : SWITCHED_OFF));
    void this.options.driver.endSession(work.session).catch(() => {});
  }

  /** Ends all computer work and lets the display sleep again. */
  stop() {
    [...this.work.keys()].forEach((conversationId) => this.workOver(conversationId));
    this.displayAwake.stop();
  }

  private get platform() {
    return this.options.platform ?? process.platform;
  }

  private workFor(conversationId: string): Work {
    this.assertOn();
    const refusal = this.options.permissions.refusal(conversationId);
    if (refusal) throw new ComputerRefused(refusal);
    const underWay = this.work.get(conversationId);
    if (underWay) return underWay;
    const session = `mirador-${conversationId.slice(0, 8)}-${++this.sessionsStarted}`;
    const work: Work = { conversationId, stop: new AbortController(), session, leaves: new Map(), waitingForUser: 0 };
    this.work.set(conversationId, work);
    this.syncDisplayAwake();
    return work;
  }

  private syncDisplayAwake() {
    this.displayAwake.setRunningTurns([...this.work.values()].filter((work) => work.waitingForUser === 0).length);
  }

  private assertOn() {
    if (!this.options.isOn()) throw new ComputerRefused(SWITCHED_OFF);
  }

  /** The owner may have switched it off since the work began, as while a card waited, and a call would start the driver again. */
  private async call({ stop }: Work, tool: string, args: Record<string, unknown> = {}) {
    this.assertOn();
    return this.options.driver.call(tool, args, { signal: stop.signal, timeoutMs: ACTION_TIMEOUT_MS });
  }

  private async listed<T>(work: Work, tool: "list_windows" | "list_apps", of: "windows" | "apps"): Promise<T[]> {
    const { isError, text, data } = await this.call(work, tool);
    if (isError) throw new ComputerRefused(inAgentsWords(text));
    return (data[of] as T[] | undefined) ?? [];
  }

  private listedApps(work: Work) {
    return this.listed<ListedApp>(work, "list_apps", "apps");
  }

  /** Only macOS names an app apart from its windows, by a bundle id that no other app can carry. */
  private async foundWindows(work: Work): Promise<FoundWindow[]> {
    const windows = await this.listed<DesktopWindow>(work, "list_windows", "windows");
    const apps = this.platform === "darwin" ? await this.listedApps(work) : [];
    return windows.filter(isWorkWindow).flatMap((window) => {
      const app = appOfWindow(window, apps);
      return app && !isMiradors(app, window.title) ? [{ window, app }] : [];
    });
  }

  /** A window's title can tell a good deal, so only an allowed app's are shown. */
  private describeApp(work: Work, windows: FoundWindow[]) {
    const { app } = windows[0]!;
    if (!this.takesLeave(work, app, "control")) return `${app.name}: ${countOf(windows)}, not allowed yet`;
    return [`${app.name}:`, ...windows.map(({ window }) => windowLine(window))].join("\n");
  }

  private async allowedWindow(work: Work, windowId: number, wants: ComputerRequest["wants"], limits: CallerLimits): Promise<FoundWindow> {
    const found = await this.findWindow(work, windowId);
    const askedToControl = await this.letIn(work, found.app, "control", limits);
    const askedForForeground = wants === "foreground" && (await this.letIn(work, found.app, "foreground", limits));
    return askedToControl || askedForForeground ? this.stillThere(work, windowId, found.app) : found;
  }

  /** While the user decided, the window can have closed, or a browser's can have come to show Mirador. */
  private async stillThere(work: Work, windowId: number, app: DesktopApp) {
    const found = await this.findWindow(work, windowId);
    if (found.app.key !== app.key) throw new ComputerRefused(`Window ${windowId} is no longer ${app.name}'s. Call computer_apps for the windows open now.`);
    return found;
  }

  private async findWindow(work: Work, windowId: number): Promise<FoundWindow> {
    const found = (await this.foundWindows(work)).find(({ window }) => window.window_id === windowId);
    if (!found) throw new ComputerRefused(`There is no window ${windowId} to control: it closed, or it shows Mirador, which can't be controlled. Call computer_apps for the windows open now.`);
    return found;
  }

  private isAllowedByUser({ conversationId }: Work, what: string) {
    return this.options.permissions.allowed(conversationId).includes(what);
  }

  /** Whether it may go ahead without asking, which uses up a leave given for one action. */
  private takesLeave(work: Work, app: DesktopApp, wants: ComputerRequest["wants"]) {
    if (this.options.permissions.allowsWithoutAsking(work.conversationId, { app: app.name, wants })) return true;
    const what = leaveFor(app, wants);
    if (this.isAllowedByUser(work, what)) return true;
    const leave = work.leaves.get(what);
    if (leave === "once") work.leaves.delete(what);
    return leave !== undefined;
  }

  /** Asks the user unless they allowed it before; says whether it had to. An answer that comes after the agent gave up waiting still counts. */
  private async letIn(work: Work, app: DesktopApp, wants: ComputerRequest["wants"], { askWaitMs }: CallerLimits) {
    let asked = false;
    while (!this.takesLeave(work, app, wants)) {
      const answer = this.askUser(work, app, wants);
      const given = await (askWaitMs === undefined ? answer : Promise.race([answer, Bun.sleep(askWaitMs).then(() => "waiting" as const)]));
      if (given === "withdrawn") this.assertOn();
      if (given === "denied" || given === "withdrawn" || given === "waiting") throw new ComputerRefused(whyNotLetIn(given, app, wants));
      asked = true;
    }
    return asked;
  }

  private async askUser(work: Work, app: DesktopApp, wants: ComputerRequest["wants"]) {
    const reach = wants === "control" ? reachOf(app) : null;
    work.waitingForUser++;
    this.syncDisplayAwake();
    try {
      const answer = await this.options.permissions.ask(work.conversationId, { app: app.name, wants, ...(reach && { reach }) });
      if (answer === "conversation") this.options.permissions.allow(work.conversationId, leaveFor(app, wants));
      if (answer === "turn" || answer === "once") work.leaves.set(leaveFor(app, wants), answer);
      return answer;
    } finally {
      work.waitingForUser--;
      this.syncDisplayAwake();
    }
  }

  private async appMeant(work: Work, asked: string): Promise<FoundApp> {
    const meant = appsMeant(asked, await this.listedApps(work));
    const [first] = meant;
    if (!first) throw new ComputerRefused(`No app here is called "${asked}". computer_apps lists the ones with a window open.`);
    const names = [...new Set(meant.map(({ name }) => name))];
    if (names.length > 1) throw new ComputerRefused(`"${asked}" could be any of these, so give one's whole name: ${names.slice(0, NAMES_SUGGESTED).join(", ")}.`);
    const app = appOfListed(first, this.platform);
    return { ...app, listings: meant.filter((listed) => appOfListed(listed, this.platform).key === app.key) };
  }

  private async windowsOf(work: Work, { key, listings }: FoundApp) {
    const found = await this.foundWindows(work);
    return found.filter(({ window, app }) => app.key === key || listings.some((listed) => isWindowOf(listed, window)));
  }

  /** By what the system lists for the app, never by the agent's words: on Linux the driver runs a name as a command first. */
  private async launch(work: Work, app: FoundApp): Promise<FoundWindow[]> {
    const how = app.listings.map(({ bundle_id, launch_path }) => (this.platform === "darwin" ? { bundle_id } : { launch_path })).find((by) => Object.values(by).every(Boolean));
    if (!how) throw new ComputerRefused(`${app.name} can't be opened from here. Ask the user to open it.`);
    const launched = await this.call(work, "launch_app", how);
    if (launched.isError) throw new ComputerRefused(inAgentsWords(launched.text));
    const giveUpAt = Date.now() + (this.options.newWindowWaitMs ?? NEW_WINDOW_WAIT_MS);
    let windows: FoundWindow[] = [];
    while (windows.length === 0 && Date.now() < giveUpAt) {
      await Bun.sleep(NEW_WINDOW_POLL_MS);
      const listedNow = await this.listedApps(work);
      const listings = listedNow.filter((listed) => app.listings.some((before) => isSameListing(listed, before)));
      windows = await this.windowsOf(work, { ...app, listings });
    }
    return windows;
  }

  private rememberSnapshot(snapshot: string, of: { session: string; windowId: number }) {
    this.snapshots.delete(snapshot);
    this.snapshots.set(snapshot, of);
    if (this.snapshots.size > REMEMBERED_SNAPSHOTS) this.snapshots.delete(this.snapshots.keys().next().value!);
  }

  private assertOfWindow(element: string, { session }: Work, windowId: number) {
    const snapshot = this.snapshots.get(element.split(":")[0]!);
    if (snapshot?.session === session && snapshot.windowId === windowId) return;
    throw new ComputerRefused(`"${element}" isn't an element of window ${windowId} as you last saw it. Call computer_look for its elements.`);
  }

  private async whyNotDone(work: Work, { text, data }: DriverResult) {
    if (codeOf(data) === "background_unavailable") {
      return "This can't be done in the background. If there is no other way, such as acting on an element instead of a point, call computer_act again with foreground: true; the user is then asked to let you use the mouse and keyboard.";
    }
    return (await this.missingGrants(work)) ?? inAgentsWords(text);
  }

  /** What macOS still keeps from the driver, which its other answers don't always tell; null elsewhere. */
  private async missingGrants(work: Work) {
    if (this.platform !== "darwin") return null;
    const { data } = await this.call(work, "check_permissions", { prompt: false });
    const missing = [data.accessibility === false && "Accessibility", data.screen_recording === false && "Screen & System Audio Recording"].filter(Boolean);
    return missing.length > 0 ? `macOS doesn't let Mirador's computer driver do this yet: ${missing.join(" and ")} isn't allowed for it. Ask the user to open Mirador's settings, which show how to allow it.` : null;
  }
}

function driverCall(action: WindowAction) {
  try {
    return driverCallFor(action);
  } catch (error) {
    if (error instanceof ActionProblem) throw new ComputerRefused(error.message);
    throw error;
  }
}

const codeOf = (data: DriverResult["data"]) => (data.refusal as { code?: unknown } | undefined)?.code ?? data.code;

function whyNotLetIn(given: "denied" | "withdrawn" | "waiting", app: DesktopApp, wants: ComputerRequest["wants"]) {
  const what = wants === "control" ? `control ${app.name}` : `bring ${app.name} to the front and use the mouse and keyboard`;
  switch (given) {
    case "denied":
      return `The user said no: you may not ${what}. Don't ask again unless they tell you to; do it another way, or say what they would have to do.`;
    case "withdrawn":
      return `The turn ended before the user let you ${what}.`;
    case "waiting":
      return `The user hasn't said yet whether you may ${what}. Call this again to go on waiting; if you end your turn, the request is withdrawn.`;
  }
}
