import type { ComputerRequest } from "../../shared/model.ts";
import { MAC_BUNDLE_ID } from "./driver-release.ts";

/** A window as cua-driver's `list_windows` gives it. */
export interface DesktopWindow {
  window_id: number;
  pid: number | null;
  app_name: string;
  title: string;
  bounds: { x: number; y: number; width: number; height: number };
  layer?: number;
}

/** An app as cua-driver's `list_apps` gives it, installed or running; its pid is 0 while it doesn't run. */
export interface ListedApp {
  name: string;
  pid: number;
  bundle_id: string | null;
  launch_path: string | null;
  /** Only Linux says which windows are an app's, as apps there can share a process. */
  windows?: { window_id: number }[];
}

/** An app the user can allow: `key` tells it from every other, `name` is what the user reads. */
export interface DesktopApp {
  key: string;
  name: string;
}

const MENU_BAR_HEIGHT = 40;

/** The windows a person would call windows: not the menu bar strips and hidden helpers macOS lists beside them. */
export const isWorkWindow = ({ layer = 0, title, bounds }: DesktopWindow) => (layer === 0 || title !== "") && bounds.height > MENU_BAR_HEIGHT && bounds.width > MENU_BAR_HEIGHT;

const withoutExtension = (name: string) => name.replace(/\.(exe|app)$/i, "");

const appNamed = (name: string): DesktopApp => ({ key: `name:${withoutExtension(name).toLowerCase()}`, name: withoutExtension(name) });

const appWithBundle = (bundleId: string, name: string): DesktopApp => ({ key: `bundle:${bundleId.toLowerCase()}`, name: withoutExtension(name) });

/** One Windows process that frames every Store app, so its windows are told apart by their titles, which are the apps' names. */
const STORE_APP_FRAME = /^ApplicationFrameHost(\.exe)?$/i;

/** Whose window it is, or null where the system doesn't say, as an app nobody can name can't be allowed either. */
export function appOfWindow({ app_name, title, pid }: DesktopWindow, apps: ListedApp[]): DesktopApp | null {
  if (STORE_APP_FRAME.test(app_name)) return title.trim() ? appNamed(title.trim()) : null;
  const bundleId = pid ? apps.find((app) => app.pid === pid)?.bundle_id : null;
  if (bundleId && app_name) return appWithBundle(bundleId, app_name);
  return app_name.trim() ? appNamed(app_name.trim()) : null;
}

/** The windows of a listed app, which its windows' own names may not tell, as "Text Editor" shows windows named after its program. */
export function isWindowOf(listed: ListedApp, { window_id, pid, app_name }: DesktopWindow) {
  if (listed.windows && listed.windows.length > 0) return listed.windows.some((window) => window.window_id === window_id);
  return listed.pid > 0 && listed.pid === pid && !STORE_APP_FRAME.test(app_name);
}

export const isSameListing = (one: ListedApp, other: ListedApp) => one.name === other.name && one.bundle_id === other.bundle_id && one.launch_path === other.launch_path;

export const appOfListed = ({ name, bundle_id }: ListedApp, platform: NodeJS.Platform): DesktopApp => (platform === "darwin" && bundle_id ? appWithBundle(bundle_id, name) : appNamed(name));

const comparable = (name: string) => withoutExtension(name).trim().toLowerCase();

/** The one installed app the agent means, or those it could mean: by its whole name or bundle id first, then by a part of its name. */
export function appsMeant(asked: string, apps: ListedApp[]): ListedApp[] {
  const wanted = comparable(asked);
  if (!wanted) return [];
  const named = apps.filter(({ name, bundle_id }) => comparable(name) === wanted || bundle_id?.toLowerCase() === wanted);
  const matching = named.length > 0 ? named : apps.filter(({ name }) => comparable(name).includes(wanted));
  const running = matching.filter(({ pid }) => pid > 0);
  return running.length === 1 ? running : matching;
}

const MIRADOR_BUNDLES = new Set(["bundle:com.sodre90.mirador", `bundle:${MAC_BUNDLE_ID}`]);

/** As the page titles its tab and its windows: "Mirador", "(2) Mirador", "Mirador: a page", also with the browser's name after it. */
const MIRADOR_TITLE = /^(\(\d+\) )?Mirador($|: | [-–—|] )/;

/** Mirador's own windows, in its app or in a browser: an agent there could allow itself whatever it asks for. */
export const isMiradors = (app: DesktopApp, title = "") => MIRADOR_BUNDLES.has(app.key) || comparable(app.name) === "mirador" || MIRADOR_TITLE.test(title);

const TERMINALS = /\b(terminal|windowsterminal|iterm2?|konsole|alacritty|kitty|wezterm(-gui)?|ghostty|warp|xterm|tilix|terminator|cmd|powershell|pwsh|cmux|hyper|ptyxis)\b/i;
const BROWSERS = /\b(chrome|chromium|firefox|safari|edge|msedge|brave|opera|vivaldi|arc|zen|librewolf|browser|epiphany)\b/i;

/** What the user should know before allowing the app, as allowing it allows more than its own windows. */
export function reachOf({ name }: DesktopApp): ComputerRequest["reach"] {
  const spelled = name.replaceAll(/[_.]/g, " ");
  if (TERMINALS.test(spelled)) return "terminal";
  if (BROWSERS.test(spelled)) return "browser";
  return undefined;
}
