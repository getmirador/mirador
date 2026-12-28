import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { APP_PLUGIN_API, CANVAS_PLUGIN_API, CONTEXT_HINT_API, CONVERSATION_SPEND_API, DESCRIBE_SETTINGS_API, PLUGIN_COMMAND_API, PLUGIN_GUIDE_API, PLUGIN_SCOPE_API, PLUGIN_SWITCH_API, PLUGIN_TRANSFER_API, PLUGIN_WINDOW_API, PROFILE_SETTING_GROUPS_API, PROFILE_SETTING_LAYOUT_API, PROFILE_SETTINGS_PLUGIN_API, REQUIRED_SETTING_API, ROOM_TAB_API, STARTS_CONVERSATIONS_PLUGIN_API, STATUSLINE_PLUGIN_API, TAB_PER_CONVERSATION_API, WORKSPACE_TAB_API, hasRequiredSetting, isFutureApiManifest, isPluginManifest, resolvedPluginScope, switchOf, usesProfileSettingGroupsApi, usesProfileSettingLayoutApi, usesTypedProfileSettings, type AppHost, type AppTask, type InstalledApp, type PluginManifest, type PluginSetting } from "../../shared/apps.ts";
import { itemRooms, PLUGIN_TOOL_NAME, pluginItemPlacements, type CanvasHost } from "../../shared/canvas-plugins.ts";
import { BUILT_IN_CANVAS_TOOLS } from "../canvas/tool-names.ts";
import { HostProblemError, type HostProblem } from "../../shared/host-problems.ts";
import { importAnew } from "./fresh-import.ts";

/** Held in memory, so the code served under a hash is always the code that hash was made from. */
export interface ViewCode {
  code: Uint8Array<ArrayBuffer>;
  hash: string;
}

interface LoadedPlugin {
  manifest: PluginManifest;
  folder: string;
}

/** A plugin's guide for the agent, read from its file when asked for, so an edit of it needs no restart. */
export interface PluginGuide {
  plugin: string;
  title: string;
  read(): string;
}

/** The guide a plugin's plugin.json names, if it names one. */
export const guideOf = ({ manifest, folder }: LoadedPlugin): PluginGuide[] => {
  const { guide } = manifest;
  return guide === undefined ? [] : [{ plugin: manifest.name, title: manifest.title, read: () => readFileSync(insideFolder(folder, guide), "utf8") }];
};

/** A plugin's app part. */
export interface AppPlugin extends LoadedPlugin {
  host: AppHost;
  view: ViewCode;
}

/** A plugin's canvas part. */
export interface CanvasPlugin extends LoadedPlugin {
  host: CanvasHost;
  view: ViewCode;
}

export interface PluginLoadProblem {
  folder: string;
  message: string;
  messageAbout?: HostProblem;
}

/** Thrown with a message for whoever asked: the agent as a tool error, or the user. */
export class AppProblem extends Error {}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const loadProblemOf = (folder: string, error: unknown): PluginLoadProblem => ({ folder, message: messageOf(error), ...(error instanceof HostProblemError && { messageAbout: error.problem }) });

const HOST_FUNCTIONS = ["parse", "serialize", "apply", "describe"] as const;

export const appViewPath = (plugin: AppPlugin) => `/apps/${plugin.manifest.name}/${plugin.view.hash}/view.js`;

export const canvasViewPath = (plugin: CanvasPlugin) => `/apps/${plugin.manifest.name}/${plugin.view.hash}/canvas.js`;

export const installedApp = (plugin: AppPlugin): InstalledApp => ({
  name: plugin.manifest.name,
  title: plugin.manifest.title,
  viewPath: appViewPath(plugin),
  scope: resolvedPluginScope(plugin.manifest, { hasWorkspaceTab: false, hostObserverOnly: false }),
});

/** The folders, or links to folders, in `pluginsFolder` that hold a plugin.json. */
export function pluginFolders(pluginsFolder: string): string[] {
  if (!existsSync(pluginsFolder)) return [];
  return readdirSync(pluginsFolder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => join(pluginsFolder, entry.name))
    .filter((folder) => existsSync(join(folder, "plugin.json")))
    .sort();
}

export interface LoadedPlugins {
  apps: AppPlugin[];
  canvases: CanvasPlugin[];
  problems: PluginLoadProblem[];
}

/**
 * Every folder in `pluginsFolder` with a plugin.json; one that fails to load, or that holds a release the catalog
 * revoked, is reported and the rest still load.
 */
export async function loadPlugins(pluginsFolder: string, revokedBecause: (folder: string) => string | null = () => null): Promise<LoadedPlugins> {
  const loaded: LoadedPlugins = { apps: [], canvases: [], problems: [] };
  const names = new Map<string, LoadedPlugin>();
  for (const folder of pluginFolders(pluginsFolder)) {
    try {
      const revoked = revokedBecause(folder);
      if (revoked !== null) throw new HostProblemError({ code: "plugin-release-revoked", reason: revoked });
      const { app, canvas } = await loadPlugin(folder);
      const { name } = (app ?? canvas)!.manifest;
      if (names.has(name)) throw new HostProblemError({ code: "plugin-name-already-used", name });
      if (canvas) refuseTakenToolNames(canvas, loaded.canvases);
      names.set(name, (app ?? canvas)!);
      if (app) loaded.apps.push(app);
      if (canvas) loaded.canvases.push(canvas);
    } catch (error) {
      loaded.problems.push(loadProblemOf(folder, error));
    }
  }
  return loaded;
}

function refuseTakenToolNames(plugin: CanvasPlugin, loadedBefore: CanvasPlugin[]) {
  for (const tool of Object.keys(plugin.host.tools)) {
    if (BUILT_IN_CANVAS_TOOLS.includes(tool)) throw new HostProblemError({ code: "plugin-tool-name-reserved", tool });
    const other = loadedBefore.find(({ host }) => Object.hasOwn(host.tools, tool));
    if (other) throw new HostProblemError({ code: "plugin-tool-name-taken", tool, plugin: other.manifest.name });
  }
}

/** The plugin API a plugin.json names, when it is newer than this Mirador speaks; null for any other, a broken one too. */
export function newerApiOf(manifest: unknown, maxApi = APP_PLUGIN_API): number | null {
  const api = typeof manifest === "object" && manifest !== null && "api" in manifest ? (manifest as { api?: unknown }).api : undefined;
  return typeof api === "number" && Number.isInteger(api) && api > maxApi ? api : null;
}

/** The folder's plugin.json, parsed as JSON without validating it; null when it is missing or unreadable. */
export async function readRawManifest(folder: string): Promise<unknown> {
  const file = join(folder, "plugin.json");
  if (!existsSync(file)) return null;
  try {
    return await Bun.file(file).json();
  } catch {
    return null;
  }
}

/**
 * Like readManifest, but also accepts a release for a newer plugin API so it can be cloned and built ahead of a Mirador
 * update; the newer Mirador validates the full manifest with readManifest before swapping it in.
 */
export async function readManifestForStaging(folder: string, maxApi = APP_PLUGIN_API): Promise<PluginManifest> {
  const file = join(folder, "plugin.json");
  if (!existsSync(file)) throw new HostProblemError({ code: "plugin-json-missing" });
  const manifest: unknown = await Bun.file(file).json();
  if (newerApiOf(manifest, maxApi) === null) return readManifest(folder);
  if (!isFutureApiManifest(manifest, maxApi)) throw new HostProblemError({ code: "plugin-json-invalid" });
  return manifest;
}

/** The folder's plugin.json, held to what this Mirador loads; throws what is wrong with it. */
export async function readManifest(folder: string, maxApi = APP_PLUGIN_API): Promise<PluginManifest> {
  const file = join(folder, "plugin.json");
  if (!existsSync(file)) throw new HostProblemError({ code: "plugin-json-missing" });
  const manifest: unknown = await Bun.file(file).json();
  const api = newerApiOf(manifest, maxApi);
  if (api !== null) throw new HostProblemError({ code: "plugin-api-too-new", api, newest: maxApi });
  if (!isPluginManifest(manifest)) {
    throw new HostProblemError({ code: "plugin-json-invalid" });
  }
  if (!Number.isInteger(manifest.api) || manifest.api < 1 || manifest.api > maxApi) {
    throw new HostProblemError({ code: "plugin-api-too-new", api: manifest.api, newest: maxApi });
  }
  if (manifest.canvas && manifest.api < CANVAS_PLUGIN_API) throw new HostProblemError({ code: "plugin-canvas-needs-newer-api", brought: CANVAS_PLUGIN_API, named: manifest.api });
  if (manifest.profileSettings && manifest.api < PROFILE_SETTINGS_PLUGIN_API) {
    throw new HostProblemError({ code: "plugin-profile-settings-needs-newer-api", brought: PROFILE_SETTINGS_PLUGIN_API, named: manifest.api });
  }
  if (usesTypedProfileSettings(manifest.profileSettings) && manifest.api < STATUSLINE_PLUGIN_API) {
    throw new HostProblemError({ code: "plugin-typed-settings-need-newer-api", brought: STATUSLINE_PLUGIN_API, named: manifest.api });
  }
  if (switchOf(manifest.profileSettings) && manifest.api < PLUGIN_SWITCH_API) {
    throw new HostProblemError({ code: "plugin-switch-needs-newer-api", brought: PLUGIN_SWITCH_API, named: manifest.api });
  }
  if (hasRequiredSetting(manifest.profileSettings) && manifest.api < REQUIRED_SETTING_API) {
    throw new HostProblemError({ code: "plugin-required-setting-needs-newer-api", brought: REQUIRED_SETTING_API, named: manifest.api });
  }
  if (usesProfileSettingGroupsApi(manifest) && manifest.api < PROFILE_SETTING_GROUPS_API) {
    throw new HostProblemError({ code: "plugin-profile-setting-groups-need-newer-api", brought: PROFILE_SETTING_GROUPS_API, named: manifest.api });
  }
  if (usesProfileSettingLayoutApi(manifest.profileSettings) && manifest.api < PROFILE_SETTING_LAYOUT_API) {
    throw new HostProblemError({ code: "plugin-setting-layout-needs-newer-api", brought: PROFILE_SETTING_LAYOUT_API, named: manifest.api });
  }
  if (manifest.guide !== undefined && manifest.api < PLUGIN_GUIDE_API) {
    throw new HostProblemError({ code: "plugin-guide-needs-newer-api", brought: PLUGIN_GUIDE_API, named: manifest.api });
  }
  if ((manifest.scope !== undefined || manifest.defaultWorkspaces !== undefined) && manifest.api < PLUGIN_SCOPE_API) {
    throw new HostProblemError({ code: "plugin-scope-needs-newer-api", brought: PLUGIN_SCOPE_API, named: manifest.api });
  }
  return manifest;
}

/** The host and view files plugin.json names, by part; throws when one is missing or outside the folder. */
export function pluginFiles(folder: string, { app, canvas }: PluginManifest) {
  const filesOf = (part: { host: string; view: string }) => ({ hostFile: insideFolder(folder, part.host), viewFile: insideFolder(folder, part.view) });
  return { app: app && filesOf(app), canvas: canvas && filesOf(canvas) };
}

/** Every plugin gives its release. */
export function refuseUnversioned(manifest: PluginManifest) {
  if (manifest.version === undefined) throw new HostProblemError({ code: "plugin-needs-version" });
}

/** Loads a canvas host module alone (without building or reading its view), e.g. for CLI settings export. */
export async function loadCanvasHost(folder: string, manifest: PluginManifest): Promise<CanvasHost | null> {
  const files = pluginFiles(folder, manifest);
  if (!files.canvas) return null;
  return canvasHostFrom(await import(files.canvas.hostFile), manifest);
}

/** A plugin's parts, as one folder holds them. */
export interface PluginParts {
  app: AppPlugin | null;
  canvas: CanvasPlugin | null;
}

export interface LiveLoad {
  /** What runs from other folders, which keeps its names. */
  others: Pick<LoadedPlugins, "apps" | "canvases">;
  revokedBecause: string | null;
  /** The name of the plugin running from the folder, which its code on disk has to keep. */
  runningName: string | null;
}

/** The folder's plugin as its code is on disk now, for use while Mirador runs; throws why it can't be used. */
export async function loadPluginLive(folder: string, { others, revokedBecause, runningName }: LiveLoad): Promise<PluginParts> {
  if (revokedBecause !== null) throw new HostProblemError({ code: "plugin-release-revoked", reason: revokedBecause });
  const manifest = await readManifest(folder);
  refuseUnversioned(manifest);
  const { name } = manifest;
  if (runningName !== null && name !== runningName) throw new HostProblemError({ code: "plugin-name-changed", name, runningName });
  if ([...others.apps, ...others.canvases].some((other) => other.manifest.name === name)) throw new HostProblemError({ code: "plugin-name-already-used", name });
  const { app, canvas } = pluginFiles(folder, manifest);
  if (manifest.guide !== undefined) insideFolder(folder, manifest.guide);
  await importAnew(
    folder,
    [app, canvas].flatMap((part) => part?.hostFile ?? []),
  );
  const parts = await loadPlugin(folder);
  if (parts.canvas) refuseTakenToolNames(parts.canvas, others.canvases);
  return parts;
}

async function loadPlugin(folder: string): Promise<PluginParts> {
  const manifest = await readManifest(folder);
  refuseUnversioned(manifest);
  const files = pluginFiles(folder, manifest);
  if (manifest.guide !== undefined) insideFolder(folder, manifest.guide);
  const loaded = { manifest, folder };
  return {
    app: files.app ? { ...loaded, host: hostFrom(await import(files.app.hostFile)), view: await viewCode(files.app.viewFile) } : null,
    canvas: files.canvas ? { ...loaded, host: canvasHostFrom(await import(files.canvas.hostFile), manifest), view: await viewCode(files.canvas.viewFile) } : null,
  };
}

const VIEW_SETTLES_MS = 100;

export interface ViewWatching {
  stop(): void;
  /**
   * Stops following the views of the plugin in `folder`, whose folder Windows won't rename while a watch is open in it;
   * the function it returns follows them again, for when the folder stayed where it was.
   */
  letGoOf(folder: string): () => void;
  /** Follows the views of the folder's parts as they are now, and no longer what was followed there before. */
  follow(folder: string, parts: PluginParts): void;
}

/**
 * Follows the plugins' views: a view built again is read again under its new hash, and `onChange` hears of it, for the
 * pages to load it. Each view's folder is watched rather than the file, which a build may replace.
 */
export function watchViews({ apps, canvases }: Pick<LoadedPlugins, "apps" | "canvases">, onChange: () => void): ViewWatching {
  const followed = (plugin: AppPlugin | CanvasPlugin, viewFile: string) => ({ folder: resolve(plugin.folder), ...followedView(plugin, viewFile, onChange) });
  const followedApp = (plugin: AppPlugin) => followed(plugin, followableFile(plugin.folder, plugin.manifest.app!.view));
  const followedCanvas = (plugin: CanvasPlugin) => followed(plugin, followableFile(plugin.folder, plugin.manifest.canvas!.view));
  let views = [...apps.map(followedApp), ...canvases.map(followedCanvas)];
  const viewsIn = (folder: string) => views.filter((view) => view.folder === resolve(folder));
  return {
    stop: () => views.forEach((view) => view.stop()),
    letGoOf: (folder) => {
      const letGo = viewsIn(folder);
      letGo.forEach((view) => view.stop());
      return () => letGo.forEach((view) => view.start());
    },
    follow: (folder, { app, canvas }) => {
      const before = viewsIn(folder);
      before.forEach((view) => view.stop());
      views = [...views.filter((view) => !before.includes(view)), ...(app ? [followedApp(app)] : []), ...(canvas ? [followedCanvas(canvas)] : [])];
    },
  };
}

/** A loaded plugin's view may be gone for a moment, as while a build replaces it, and is followed where it comes back. */
function followableFile(folder: string, view: string) {
  const file = resolve(folder, view);
  return existsSync(file) ? realpathSync(file) : file;
}

/** One view, followed from the start; a read under way when it stops is dropped, so a stale build never replaces a newer one. */
function followedView(plugin: AppPlugin | CanvasPlugin, viewFile: string, onChange: () => void) {
  let watcher: FSWatcher | null = null;
  let settling: Timer | undefined;
  let watchRound = 0;
  const readAgain = async (round: number) => {
    const view = await viewCode(viewFile).catch(() => null);
    if (round !== watchRound || !view || view.hash === plugin.view.hash) return;
    plugin.view = view;
    onChange();
  };
  const settleFor = (round: number) => (_event: string, file: string | null) => {
    if (round !== watchRound || file !== basename(viewFile)) return;
    clearTimeout(settling);
    settling = setTimeout(() => readAgain(round), VIEW_SETTLES_MS);
  };
  const start = () => {
    if (watcher) return;
    watchRound++;
    try {
      watcher = watch(dirname(viewFile), settleFor(watchRound));
    } catch (error) {
      console.warn(`A new build of ${viewFile} shows only after a restart: ${messageOf(error)}`);
    }
  };
  const stop = () => {
    watchRound++;
    clearTimeout(settling);
    watcher?.close();
    watcher = null;
  };
  start();
  return { start, stop };
}

async function viewCode(viewFile: string): Promise<ViewCode> {
  const code = await Bun.file(viewFile).bytes();
  return { code, hash: createHash("sha256").update(code).digest("hex").slice(0, 16) };
}

function insideFolder(folder: string, relativePath: string) {
  const file = resolve(folder, relativePath);
  if (!file.startsWith(resolve(folder) + sep)) throw new HostProblemError({ code: "plugin-file-outside-folder", path: relativePath });
  if (!existsSync(file)) throw new HostProblemError({ code: "plugin-file-missing", path: relativePath });
  const realFolder = realpathSync(folder);
  const realFile = realpathSync(file);
  if (!realFile.startsWith(realFolder + sep)) throw new HostProblemError({ code: "plugin-file-outside-folder", path: relativePath });
  return realFile;
}

const exportsOf = (module: Record<string, unknown>) => (typeof module.default === "object" && module.default !== null ? module.default : module) as Record<string, unknown>;

function hostFrom(module: Record<string, unknown>): AppHost {
  const host = exportsOf(module);
  const missing = HOST_FUNCTIONS.filter((name) => typeof host[name] !== "function");
  if (missing.length > 0) throw new HostProblemError({ code: "plugin-host-module-missing-exports", names: missing.join(", ") });
  const unusableTasks = Object.entries((host.tasks ?? {}) as Record<string, Partial<AppTask> | null>)
    .filter(([, task]) => typeof task?.title !== "string" || typeof task.run !== "function")
    .map(([name]) => name);
  if (unusableTasks.length > 0) throw new HostProblemError({ code: "plugin-tasks-unusable", tasks: unusableTasks.join(", ") });
  return host as unknown as AppHost;
}

const isFunction = (value: unknown) => typeof value === "function";
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** One of the plugin's settings whose choices are exactly the rooms an item opens in. */
const isRoomSetting = (settings: PluginSetting[], id: unknown) => {
  const values = settings.find((setting) => setting.id === id)?.choices.map(({ value }) => value);
  return values !== undefined && values.length === itemRooms.length && itemRooms.every((room) => values.includes(room));
};

function canvasHostFrom(module: Record<string, unknown>, { api, settings = [] }: PluginManifest): CanvasHost {
  const host = exportsOf(module);
  const needs: HostProblem[] = [];
  if (!isObject(host.items)) needs.push({ code: "canvas-need-items" });
  if (!isObject(host.tools)) needs.push({ code: "canvas-need-tools" });
  const items = isObject(host.items) ? host.items : {};
  const tools = isObject(host.tools) ? host.tools : {};
  for (const [name, item] of Object.entries(items)) {
    const { icon, placement, opensWithRoom, ...functions } = (isObject(item) ? item : {}) as Record<string, unknown>;
    const optionalFunctions = (["count", "outcome", "listed"] as const).map((key) => functions[key]);
    if (typeof icon !== "string" || !pluginItemPlacements.includes(placement as never) || optionalFunctions.some((value) => value !== undefined && !isFunction(value))) {
      needs.push({ code: "canvas-need-item-shape", item: name, placements: [...pluginItemPlacements] });
    }
    const namesRoomSetting = isObject(opensWithRoom) && isRoomSetting(settings, opensWithRoom.setting);
    if (opensWithRoom !== undefined && typeof opensWithRoom !== "boolean" && !namesRoomSetting) {
      needs.push({ code: "canvas-need-item-opens-with-room", item: name, rooms: [...itemRooms] });
    }
  }
  for (const [name, tool] of Object.entries(tools)) {
    const { description, input, run, command } = (isObject(tool) ? tool : {}) as Record<string, unknown>;
    if (!PLUGIN_TOOL_NAME.test(name)) needs.push({ code: "canvas-need-tool-name", tool: name });
    if (typeof description !== "string" || !isObject(input) || !isFunction(run)) needs.push({ code: "canvas-need-tool-shape", tool: name });
    if (command !== undefined && !isCommandShape(command)) needs.push({ code: "canvas-need-command-shape", tool: name });
  }
  if (host.action !== undefined && !isFunction(host.action)) needs.push({ code: "canvas-need-action-function" });
  if (host.note !== undefined && !isFunction(host.note)) needs.push({ code: "canvas-need-note-function" });
  if (host.activity !== undefined && !isFunction(host.activity)) needs.push({ code: "canvas-need-activity-function" });
  const window = host.window as Record<string, unknown> | undefined;
  if (window !== undefined && !(isObject(window) && isFunction(window.state) && (window.action === undefined || isFunction(window.action)))) {
    needs.push({ code: "canvas-need-window-shape" });
  }
  if ((host.activity !== undefined || window !== undefined) && api < PLUGIN_WINDOW_API) {
    throw new HostProblemError({ code: "plugin-window-needs-newer-api", brought: PLUGIN_WINDOW_API, named: api });
  }
  const workspaceTab = host.workspaceTab as Record<string, unknown> | undefined;
  if (workspaceTab !== undefined && !isWorkspaceTabShape(workspaceTab)) needs.push({ code: "canvas-need-workspace-tab-shape" });
  if (workspaceTab !== undefined && api < WORKSPACE_TAB_API) throw new HostProblemError({ code: "workspace-tab-needs-newer-api", brought: WORKSPACE_TAB_API, named: api });
  if (isObject(workspaceTab) && workspaceTab.perConversation === true && api < TAB_PER_CONVERSATION_API) {
    throw new HostProblemError({ code: "tab-per-conversation-needs-newer-api", brought: TAB_PER_CONVERSATION_API, named: api });
  }
  const workspaceTransfer = host.workspaceTransfer as Record<string, unknown> | undefined;
  if (workspaceTransfer !== undefined && !isWorkspaceTransferShape(workspaceTransfer)) needs.push({ code: "canvas-need-workspace-transfer-shape" });
  if (workspaceTransfer !== undefined && api < PLUGIN_TRANSFER_API) {
    throw new HostProblemError({ code: "plugin-workspace-transfer-needs-newer-api", brought: PLUGIN_TRANSFER_API, named: api });
  }
  const roomTab = host.roomTab as Record<string, unknown> | undefined;
  if (roomTab !== undefined && !isWorkspaceTabShape(roomTab)) needs.push({ code: "canvas-need-room-tab-shape" });
  if (host.roomAnswer !== undefined && !isFunction(host.roomAnswer)) needs.push({ code: "canvas-need-room-answer-function" });
  if ((roomTab !== undefined || host.roomAnswer !== undefined) && api < ROOM_TAB_API) {
    throw new HostProblemError({ code: "room-tab-needs-newer-api", brought: ROOM_TAB_API, named: api });
  }
  if (host.background !== undefined && !isFunction(host.background)) needs.push({ code: "canvas-need-background-function" });
  if (host.background !== undefined && api < STARTS_CONVERSATIONS_PLUGIN_API) {
    throw new HostProblemError({ code: "plugin-background-needs-newer-api", brought: STARTS_CONVERSATIONS_PLUGIN_API, named: api });
  }
  if (host.statusline !== undefined && !isFunction(host.statusline)) needs.push({ code: "canvas-need-statusline-function" });
  if (host.checkProfile !== undefined && !isFunction(host.checkProfile)) needs.push({ code: "canvas-need-check-profile-function" });
  if ((host.statusline !== undefined || host.checkProfile !== undefined) && api < STATUSLINE_PLUGIN_API) {
    throw new HostProblemError({ code: "plugin-statusline-needs-newer-api", brought: STATUSLINE_PLUGIN_API, named: api });
  }
  if (host.describeSettings !== undefined && !isFunction(host.describeSettings)) needs.push({ code: "canvas-need-describe-settings-function" });
  if (host.describeSettings !== undefined && api < DESCRIBE_SETTINGS_API) {
    throw new HostProblemError({ code: "plugin-describe-settings-needs-newer-api", brought: DESCRIBE_SETTINGS_API, named: api });
  }
  if (host.contextHint !== undefined && !isFunction(host.contextHint)) needs.push({ code: "canvas-need-context-hint-function" });
  if (host.contextHint !== undefined && api < CONTEXT_HINT_API) throw new HostProblemError({ code: "plugin-context-hint-needs-newer-api", brought: CONTEXT_HINT_API, named: api });
  if (host.conversationSpend !== undefined && !isFunction(host.conversationSpend)) needs.push({ code: "canvas-need-conversation-spend-function" });
  if (host.conversationSpend !== undefined && api < CONVERSATION_SPEND_API) {
    throw new HostProblemError({ code: "plugin-conversation-spend-needs-newer-api", brought: CONVERSATION_SPEND_API, named: api });
  }
  if (Object.values(tools).some((tool) => isObject(tool) && tool.command !== undefined) && api < PLUGIN_COMMAND_API) {
    throw new HostProblemError({ code: "plugin-command-needs-newer-api", brought: PLUGIN_COMMAND_API, named: api });
  }
  if (needs.length > 0) throw new HostProblemError({ code: "canvas-host-module-needs", needs });
  return host as unknown as CanvasHost;
}

const isWorkspaceTabShape = (tab: unknown) =>
  isObject(tab) && isFunction(tab.state) && [tab.shows, tab.action].every((part) => part === undefined || isFunction(part)) && (tab.perConversation === undefined || typeof tab.perConversation === "boolean");

const isWorkspaceTransferShape = (transfer: unknown) =>
  isObject(transfer) && isFunction(transfer.exportWorkspace) && isFunction(transfer.planImportWorkspace) && isFunction(transfer.importWorkspace);

const isCommandShape = (command: unknown) => isObject(command) && typeof command.description === "string" && command.description.trim() !== "";
