import { release as systemRelease } from "node:os";
import { isEveryGrantGiven, type ComputerGrants, type ComputerSetupRequest, type ComputerStatus } from "../../shared/computer-setup.ts";
import type { HostProblem } from "../../shared/host-problems.ts";
import type { HoldAwake } from "../keep-awake.ts";
import { ComputerControl, type ComputerPermissions } from "./computer-control.ts";
import { ComputerDriver, NoDesktopSessionError } from "./computer-driver.ts";
import { DriverInstaller } from "./driver-installer.ts";
import type { DriverPackage } from "./driver-release.ts";

export interface ComputerSetupOptions {
  dataDir: string;
  permissions: ComputerPermissions;
  /** Whether the owner lets agents control this computer, kept across restarts. */
  switchedOn: { get(): boolean; set(on: boolean): void };
  onChange: () => void;
  platform?: NodeJS.Platform;
  /** What to install instead of the pinned release for this system. */
  release?: DriverPackage | null;
  /** Runs macOS's `open` with the arguments. */
  open?: (args: string[]) => void;
  /** Darwin's version, such as "27.3.0". */
  systemVersion?: string;
  holdDisplayAwake?: HoldAwake;
}

const GRANT_LISTS: Record<keyof ComputerGrants, string> = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
};
const FIRST_DARWIN_WITH_LISTS_FILLED_BY_HAND = 26;

const openOnMac = (args: string[]) => void Bun.spawn(["open", ...args], { stdio: ["ignore", "ignore", "ignore"] });

const SYSTEMS: Partial<Record<NodeJS.Platform, ComputerStatus["system"]>> = { darwin: "macos", win32: "windows" };

const problemFrom = (error: unknown): HostProblem =>
  error instanceof NoDesktopSessionError
    ? { code: "no-desktop-session" }
    : { code: "settings-item-failed", name: "cua-driver", cause: error instanceof Error ? error.message : String(error) };

/** Setting this computer up for agents to control: the driver's download, the owner's switch, and what the system still asks for. */
export class ComputerSetup {
  /** Null where the driver has no version for this system. */
  readonly control: ComputerControl | null;
  private readonly driver: ComputerDriver | null;
  private readonly installer: DriverInstaller;
  private readonly platform: NodeJS.Platform;
  private grants: ComputerGrants | null = null;
  private problem: HostProblem | null = null;
  private checking: Promise<void> | null = null;
  private removing: Promise<void> | null = null;
  private shown = "";

  constructor(private readonly options: ComputerSetupOptions) {
    const { dataDir, permissions, release } = options;
    this.platform = options.platform ?? process.platform;
    this.installer = new DriverInstaller({ dataDir, platform: this.platform, release, onChange: () => this.changed() });
    this.driver = this.installer.program ? new ComputerDriver({ dataDir, program: this.installer.program, platform: this.platform }) : null;
    this.control = this.driver && new ComputerControl({ driver: this.driver, permissions, platform: this.platform, isOn: () => this.isOn(), holdDisplayAwake: options.holdDisplayAwake });
  }

  status(): ComputerStatus {
    return {
      driver: this.installer.status(),
      downloadBytes: this.installer.downloadBytes,
      system: SYSTEMS[this.platform] ?? "linux",
      on: this.options.switchedOn.get(),
      grants: this.grants,
      grantsAddedByHand: this.platform === "darwin" && parseInt(this.options.systemVersion ?? systemRelease()) >= FIRST_DARWIN_WITH_LISTS_FILLED_BY_HAND,
      driverAppPath: this.platform === "darwin" ? this.appOfDriver() : null,
      problem: this.problem,
    };
  }

  isOn() {
    return !this.removing && this.installer.executable() !== null && this.options.switchedOn.get();
  }

  load() {
    return this.installer.load();
  }

  async handle(request: ComputerSetupRequest) {
    switch (request.type) {
      case "computer.set-up":
        return this.setUp();
      case "computer.cancel":
        return this.installer.cancel();
      case "computer.switch":
        return this.switchTo(request.on);
      case "computer.remove":
        return this.remove();
      case "computer.check":
        return this.check();
      case "computer.show-grant":
        return this.openOnScreen(GRANT_LISTS[request.grant]);
      case "computer.show-driver":
        return this.openOnScreen("-R", this.appOfDriver());
    }
  }

  async setUp() {
    await this.removing;
    this.options.switchedOn.set(true);
    await this.installer.install();
    await this.check();
  }

  async switchTo(on: boolean) {
    this.options.switchedOn.set(on);
    this.changed();
    if (!on) {
      this.control?.stop();
      return this.driver?.stop();
    }
    await this.checking;
    await this.check();
  }

  remove() {
    this.removing ??= this.takeAway().finally(() => (this.removing = null));
    return this.removing;
  }

  /** Whether the driver reaches the desktop, and what macOS still keeps from it. */
  check() {
    this.checking ??= this.tryDriver().finally(() => (this.checking = null));
    return this.checking;
  }

  async stop() {
    this.control?.stop();
    this.installer.cancel();
    await this.driver?.stop();
  }

  private async takeAway() {
    this.options.switchedOn.set(false);
    this.changed();
    this.control?.stop();
    await this.driver?.stop();
    await this.installer.remove();
    this.grants = null;
    this.problem = null;
    this.changed();
  }

  private openOnScreen(...args: (string | null | undefined)[]) {
    if (this.platform === "darwin" && args.every(Boolean)) (this.options.open ?? openOnMac)(args as string[]);
  }

  /** The .app folder that macOS lists, which holds the program. */
  private appOfDriver() {
    return this.installer.executable()?.match(/^.*\.app(?=\/)/)?.[0] ?? this.installer.executable();
  }

  /** A running program goes on hearing that it may not record the screen after the user allowed it, so it starts anew while a grant is missing. */
  private async tryDriver() {
    const { driver } = this;
    if (!driver || !this.isOn()) return;
    if (this.grants && !isEveryGrantGiven(this.grants)) await driver.stop();
    if (!this.isOn()) return;
    let [grants, problem] = [this.grants, null as HostProblem | null];
    try {
      if (this.platform === "darwin") grants = await this.askForGrants(driver);
      else await driver.call("list_windows");
    } catch (error) {
      problem = problemFrom(error);
    }
    if (!this.isOn()) return;
    this.grants = grants;
    this.problem = problem;
    this.changed();
  }

  private async askForGrants(driver: ComputerDriver): Promise<ComputerGrants> {
    const { data } = await driver.call("check_permissions", { prompt: false });
    return { accessibility: data.accessibility === true, screenRecording: data.screen_recording === true };
  }

  /** Settings asks again every few seconds while it waits for a permission, which mostly changes nothing. */
  private changed() {
    const now = JSON.stringify(this.status());
    if (now === this.shown) return;
    this.shown = now;
    this.options.onChange();
  }
}
