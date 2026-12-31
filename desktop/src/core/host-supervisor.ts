import { isHostCommandLine } from "./host-command.ts";
import type { BackgroundHost } from "./background-host.ts";
import type { PidFile, ProcessTable } from "./processes.ts";
import type { DesktopSettings } from "./settings.ts";
import { HOST_RESTART_EXIT_CODE } from "../../../shared/host-relaunch.ts";
import type { HostStatus } from "../../../shared/host-status.ts";

export type { HostStatus };

export interface SupervisorPorts {
  port: number;
  logPath: string;
  settings: { current(): DesktopSettings; update(patch: Partial<DesktopSettings>): DesktopSettings };
  hostAnswers(): Promise<boolean>;
  spawnHost(settings: DesktopSettings, exited: (exitCode: number | null) => void): number;
  processes: ProcessTable;
  pidFile: PidFile;
  background: BackgroundHost;
  pause(milliseconds: number): Promise<void>;
  now(): number;
}

const POLL_MILLISECONDS = 250;
const START_ATTEMPTS = 480;
const STOP_ATTEMPTS = 60;
/** The wait before a crashed host is started again, longer with each crash in a row, as what ended it may last. */
const CRASH_RESTART_DELAYS_MILLISECONDS = [1_000, 5_000, 15_000, 60_000];
/** A host that ran this long before it crashed is no crash in a row. */
const STEADY_MILLISECONDS = 10 * 60_000;

/** `awaited` while a start waits for it to answer: that start then hears of its end, and says so or tries again. */
type OwnHost = { pid: number; startedAt: number; awaited: boolean; ended: boolean };

export class HostSupervisor {
  /** The host this app started last, until the app stops it: should it end by itself meanwhile, the app starts it again. */
  private ownHost: OwnHost | null = null;
  /** The round of tries under way to start a host again that ended by itself; a newer round or a stop ends it. */
  private comingBack: symbol | null = null;
  private crashesInARow = 0;

  constructor(private readonly ports: SupervisorPorts) {}

  async status(): Promise<HostStatus> {
    if (!(await this.ports.hostAnswers())) return "stopped";
    if (await this.ports.background.isLoaded()) return "background";
    return this.ownedPid() === null ? "external" : "owned";
  }

  async start(): Promise<HostStatus> {
    const current = await this.status();
    if (current !== "stopped") return current;
    await this.launch(this.ports.settings.current());
    return this.status();
  }

  async restart(): Promise<HostStatus> {
    const current = await this.status();
    if (current === "external") throw new Error("This app did not start the host that answers on this port, so it will not restart it.");
    if (current === "background") {
      await this.ports.background.restart();
      await this.waitForHost(null);
    } else {
      await this.stopOwned();
      await this.launch(this.ports.settings.current());
    }
    return this.status();
  }

  /** Synchronous so it can run inside the quit handler; the host shuts itself down on SIGTERM. */
  terminateOwned() {
    this.ownHost = null;
    this.comingBack = null;
    this.crashesInARow = 0;
    const pid = this.ownedPid();
    if (pid === null) return false;
    this.ports.processes.terminate(pid);
    this.ports.pidFile.clear();
    return true;
  }

  async enableBackground() {
    const current = await this.status();
    if (current === "external") {
      throw new Error(`A host that this app did not start already answers on port ${this.ports.port}. Stop it, then turn this on.`);
    }
    const settings = { ...this.ports.settings.current(), hostRunsInBackground: true };
    if (current === "owned") await this.stopOwned();
    else this.terminateOwned();
    try {
      await this.ports.background.ensureLoaded(settings);
      await this.waitForHost(null);
    } catch (error) {
      await this.ports.background.remove().catch(() => {});
      await this.launch(this.ports.settings.current()).catch(() => {});
      throw error;
    }
    this.ports.settings.update({ hostRunsInBackground: true });
  }

  /** Only Windows needs this: elsewhere the background host keeps running through an update, and is reloaded after it. */
  async stopBackgroundBeforeUpdate(runsTheAppSCopy: boolean) {
    if (runsTheAppSCopy && (await this.status()) === "background") await this.ports.background.stopBeforeUpdate();
  }

  async disableBackground() {
    const wasBackground = (await this.status()) === "background";
    await this.ports.background.remove();
    if (wasBackground) await this.waitForHostToStop();
    this.ports.settings.update({ hostRunsInBackground: false });
    await this.start();
  }

  private async launch(settings: DesktopSettings) {
    if (settings.hostRunsInBackground) {
      await this.ports.background.ensureLoaded(settings);
      return this.waitForHost(null);
    }
    return this.startOwned(settings);
  }

  private async startOwned(settings: DesktopSettings) {
    const host = this.spawnOwned(settings);
    host.awaited = true;
    try {
      await this.waitForHost(host.pid);
    } finally {
      host.awaited = false;
    }
    if (host.ended && this.ownHost === host) throw this.exitedRightAfterStarting();
  }

  private spawnOwned(settings: DesktopSettings): OwnHost {
    const running = this.ownedPid();
    if (running !== null && this.ownHost?.pid === running) return this.ownHost;
    const host: OwnHost = { pid: running ?? 0, startedAt: this.ports.now(), awaited: false, ended: false };
    if (running === null) {
      host.pid = this.ports.spawnHost(settings, (exitCode) => this.ownHostExited(host, exitCode));
      this.ports.pidFile.write(host.pid);
    }
    this.ownHost = host;
    return host;
  }

  /** A host asked to stop exits with 0, also when something other than the app asked it to. */
  private ownHostExited(host: OwnHost, exitCode: number | null) {
    host.ended = true;
    this.forgetPid(host.pid);
    if (this.ownHost !== host || exitCode === 0) return;
    const restarts = exitCode === HOST_RESTART_EXIT_CODE;
    if (host.awaited && !restarts) return;
    if (!restarts) console.error(`the host crashed (exit code ${exitCode}), so the app starts it again; its log is ${this.ports.logPath}`);
    if (this.ports.now() - host.startedAt >= STEADY_MILLISECONDS) this.crashesInARow = 0;
    void this.startAgain({ atOnce: restarts });
  }

  /**
   * Tries until a host answers, unless the app stops or starts one for another reason meanwhile. What the tray shows from
   * its next status check tells whether the host came back.
   */
  private async startAgain({ atOnce }: { atOnce: boolean }) {
    const round = Symbol();
    this.comingBack = round;
    if (!atOnce) await this.pauseAfterCrash();
    while (this.comingBack === round) {
      const status = await this.status().catch(() => "stopped" as const);
      if (status !== "stopped" || this.comingBack !== round) return;
      const started = await this.launch(this.ports.settings.current()).then(() => true, () => false);
      if (started || this.comingBack !== round) return;
      await this.pauseAfterCrash();
    }
  }

  private pauseAfterCrash() {
    const lastDelay = CRASH_RESTART_DELAYS_MILLISECONDS.length - 1;
    return this.ports.pause(CRASH_RESTART_DELAYS_MILLISECONDS[Math.min(this.crashesInARow++, lastDelay)]!);
  }

  /** Not when the file names a host started since. */
  private forgetPid(pid: number) {
    if (this.ports.pidFile.read() === pid) this.ports.pidFile.clear();
  }

  private exitedRightAfterStarting() {
    return new Error(`The host exited right after starting. Its log is ${this.ports.logPath}.`);
  }

  private ownedPid() {
    const pid = this.ports.pidFile.read();
    if (pid === null) return null;
    const commandLine = this.ports.processes.commandLine(pid);
    if (commandLine !== null && isHostCommandLine(commandLine)) return pid;
    this.ports.pidFile.clear();
    return null;
  }

  private async stopOwned() {
    this.terminateOwned();
    await this.waitForHostToStop();
  }

  private async waitForHost(spawnedPid: number | null) {
    for (let attempt = 0; attempt < START_ATTEMPTS; attempt++) {
      if (await this.ports.hostAnswers()) return;
      await this.ports.pause(POLL_MILLISECONDS);
      if (spawnedPid !== null && this.ports.processes.commandLine(spawnedPid) === null) {
        this.forgetPid(spawnedPid);
        throw this.exitedRightAfterStarting();
      }
    }
    throw new Error(`The host did not answer on port ${this.ports.port} within ${(START_ATTEMPTS * POLL_MILLISECONDS) / 1000} seconds. Its log is ${this.ports.logPath}.`);
  }

  private async waitForHostToStop() {
    for (let attempt = 0; attempt < STOP_ATTEMPTS; attempt++) {
      if (!(await this.ports.hostAnswers())) return;
      await this.ports.pause(POLL_MILLISECONDS);
    }
    throw new Error(`The host is still answering on port ${this.ports.port} after ${(STOP_ATTEMPTS * POLL_MILLISECONDS) / 1000} seconds.`);
  }
}
