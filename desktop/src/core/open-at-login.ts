import type { LaunchAgent } from "./launchd.ts";
import { openAtLoginPlist } from "./launch-agents.ts";
import { MainAppStatus, type MainAppService } from "./service-management.ts";
import type { SettingsStore } from "./settings.ts";

export interface LoginItem {
  readonly available: boolean;
  enable(): void | Promise<void>;
  disable(): void | Promise<void>;
  /** macOS's System Settings can take the app's login item away, and the app follows that rather than adding it back. */
  removedOutsideTheApp?(): boolean;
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

const isRegistered = (status: MainAppStatus) => status === MainAppStatus.enabled || status === MainAppStatus.requiresApproval;

export class MainAppLoginItem implements LoginItem {
  readonly available = true;

  constructor(
    private readonly service: MainAppService,
    private readonly earlierAgent: LaunchAgent,
  ) {}

  async enable() {
    await this.earlierAgent.uninstall();
    if (this.service.status() !== MainAppStatus.enabled) this.service.register();
  }

  async disable() {
    await this.earlierAgent.uninstall();
    if (isRegistered(this.service.status())) this.service.unregister();
  }

  /** An earlier version's LaunchAgent still to move over counts as on; one waiting for approval in System Settings, as off. */
  removedOutsideTheApp() {
    return this.earlierAgent.plistText() === null && this.service.status() !== MainAppStatus.enabled;
  }
}

export async function applyOpenAtLoginAtLaunch(item: LoginItem, settings: Pick<SettingsStore, "current" | "update" | "createdAtThisLaunch">) {
  const wanted = settings.current().openAtLogin;
  if (wanted && !settings.createdAtThisLaunch && item.removedOutsideTheApp?.()) settings.update({ openAtLogin: false });
  else if (wanted) await item.enable();
  else await item.disable();
}
