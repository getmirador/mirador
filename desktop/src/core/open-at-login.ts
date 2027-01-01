import type { LaunchAgent } from "./launchd.ts";
import { openAtLoginPlist } from "./launch-agents.ts";
import { MainAppStatus, type MainAppService } from "./service-management.ts";
import type { SettingsStore } from "./settings.ts";

export interface LoginItem {
  readonly available: boolean;
  enable(): void | Promise<void>;
  disable(): void | Promise<void>;
  /** What the user chose in macOS's System Settings since the app last ran, for the app to follow; null when nothing changed there. */
  choiceInSystemSettings?(lastRegisteredAt: string | null): boolean | null;
  /** The app's path while macOS has it as a login item, else null. */
  registeredAt?(): string | null;
}

/** macOS remembers an app switched off in System Settings, and lets only the user switch it on again. */
export class SwitchedOffInSystemSettings extends Error {
  constructor() {
    super("System Settings keeps this app from opening at login.");
  }
}

export class OpenAtLogin implements LoginItem {
  constructor(
    private readonly agent: LaunchAgent,
    private readonly appPath: string | null,
    private readonly overrides: Record<string, string>,
  ) {}

  get available() {
    return this.appPath !== null;
  }

  isEnabled() {
    return this.agent.plistText() !== null;
  }

  /** Launchd picks the plist up at the next login; bootstrapping now would only re-open the running app. */
  enable() {
    if (this.appPath === null) throw new Error("This copy is not running from an app bundle, so there is nothing to open at login.");
    const plist = openAtLoginPlist({ label: this.agent.label, appPath: this.appPath, overrides: this.overrides });
    if (this.agent.plistText() !== plist) this.agent.writePlist(plist);
  }

  disable() {
    return this.agent.uninstall();
  }
}

export class MainAppLoginItem implements LoginItem {
  readonly available = true;

  constructor(
    private readonly service: MainAppService,
    private readonly earlierAgent: LaunchAgent,
    private readonly appPath: string,
  ) {}

  /** The earlier LaunchAgent goes last, so that the app still opens at login when macOS refuses to register it. */
  async enable() {
    if (!this.isRegistered()) this.service.register();
    if (this.service.status() === MainAppStatus.requiresApproval) throw new SwitchedOffInSystemSettings();
    await this.earlierAgent.uninstall();
  }

  /** An app switched off in System Settings stays listed there, so that the user can switch it on again. */
  async disable() {
    await this.earlierAgent.uninstall();
    if (this.isRegistered()) this.service.unregister();
  }

  registeredAt() {
    return this.isRegistered() ? this.appPath : null;
  }

  /**
   * macOS reports an app removed in System Settings just as one never registered, and can report one moved to another
   * folder so too. Only an app it had at this very path was removed.
   */
  choiceInSystemSettings(lastRegisteredAt: string | null) {
    if (this.service.status() === MainAppStatus.requiresApproval) return false;
    if (this.earlierAgent.plistText() !== null) return this.service.statusOfAgent(this.earlierAgent.plistPath) === MainAppStatus.requiresApproval ? false : null;
    const wasRegistered = lastRegisteredAt === this.appPath;
    return this.isRegistered() === wasRegistered ? null : this.isRegistered();
  }

  private isRegistered() {
    return this.service.status() === MainAppStatus.enabled;
  }
}

type OpenAtLoginSettings = Pick<SettingsStore, "current" | "update">;

export async function setOpenAtLogin(on: boolean, item: LoginItem, settings: OpenAtLoginSettings) {
  if (on) await item.enable();
  else await item.disable();
  const { openAtLogin, loginItemAt } = settings.current();
  const registeredAt = item.registeredAt ? item.registeredAt() : loginItemAt;
  if (on !== openAtLogin || registeredAt !== loginItemAt) settings.update({ openAtLogin: on, loginItemAt: registeredAt });
}

export function applyOpenAtLoginAtLaunch(item: LoginItem, settings: OpenAtLoginSettings) {
  const { openAtLogin, loginItemAt } = settings.current();
  return setOpenAtLogin(item.choiceInSystemSettings?.(loginItemAt) ?? openAtLogin, item, settings);
}
