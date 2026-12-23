import type { CallOptions, DriverResult } from "../host/computer/computer-driver.ts";
import type { DesktopWindow, ListedApp } from "../host/computer/desktop-apps.ts";

export interface DriverCallMade {
  tool: string;
  args: Record<string, unknown>;
}

export const DESKTOP_TOOLS = new Set(["list_windows", "list_apps", "check_permissions", "launch_app", "get_window_state", "end_session", "click", "double_click", "right_click", "type_text", "set_value", "press_key", "hotkey", "scroll", "drag", "invoke_menu"]);

/** A 1×1 PNG. */
export const SCREENSHOT = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export const windowOf = (window_id: number, app_name: string, title: string, { pid = window_id * 10, ...rest }: Partial<DesktopWindow> = {}): DesktopWindow => ({
  window_id,
  pid,
  app_name,
  title,
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  ...rest,
});

export const listingOf = (name: string, rest: Partial<ListedApp> = {}): ListedApp => ({ name, pid: 0, bundle_id: null, launch_path: null, ...rest });

const refused = (code: string, text: string): DriverResult => ({ isError: true, text, images: [], data: { refusal: { code } } });

const answered = (text: string, data: Record<string, unknown> = {}, images: DriverResult["images"] = []): DriverResult => ({ isError: false, text, images, data });

/** A desktop that answers as cua-driver does, in the shapes it gave on macOS, Linux and Windows. */
export class FakeDesktop {
  windows: DesktopWindow[] = [];
  apps: ListedApp[] = [];
  grants = { accessibility: true, screen_recording: true };
  /** What opens when an app is started, by its bundle id or launch path. */
  opens: Record<string, () => void> = {};
  refuses: Record<string, DriverResult> = {};
  readonly calls: DriverCallMade[] = [];
  readonly endedSessions: string[] = [];
  private snapshots = 0;

  async call(tool: string, args: Record<string, unknown> = {}, { signal }: CallOptions = {}): Promise<DriverResult> {
    signal?.throwIfAborted();
    this.calls.push({ tool, args });
    return this.refuses[tool] && args.delivery_mode !== "foreground" ? this.refuses[tool] : this.answer(tool, args);
  }

  async endSession(session: string) {
    this.endedSessions.push(session);
  }

  callsOf(...tools: string[]) {
    return this.calls.filter(({ tool }) => tools.includes(tool)).map(({ args }) => args);
  }

  private answer(tool: string, args: Record<string, unknown>): DriverResult {
    switch (tool) {
      case "list_windows":
        return answered("", { windows: this.windows });
      case "list_apps":
        return answered("", { apps: this.apps });
      case "check_permissions":
        return answered("", { ...this.grants });
      case "launch_app":
        this.opens[String(args.bundle_id ?? args.launch_path)]?.();
        return answered("Launched.");
      case "get_window_state":
        return this.stateOf(args);
      default:
        return answered(`${tool} done.`, { summary: `${tool} done.`, effect: "unverifiable" });
    }
  }

  private stateOf({ window_id, include_screenshot }: Record<string, unknown>): DriverResult {
    if (!this.windows.some((window) => window.window_id === window_id)) return refused("window_not_found", "No such window. Call list_windows.");
    const snapshot_id = `s${(++this.snapshots).toString(16).padStart(8, "0")}`;
    const text = `window_id=${window_id}\nelement_token for row [N] is "${snapshot_id}:N"\n[1] button "Count"`;
    const pictured = include_screenshot !== false && this.grants.screen_recording;
    return answered(text, { snapshot_id, ...(pictured && { screenshot_width: 800, screenshot_height: 600 }) }, pictured ? [{ data: SCREENSHOT, mimeType: "image/png" }] : []);
  }
}

export const NEEDS_FOREGROUND = refused("background_unavailable", "Retry with delivery_mode foreground.");
