import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DriverStatus } from "../../shared/computer-setup.ts";
import { HostProblemError, type HostProblem } from "../../shared/host-problems.ts";
import { renameWhenFree } from "../rename-when-free.ts";
import { diskFullOr, downloadFile } from "../voice/engine/downloads.ts";
import { driverPackage, type DriverPackage } from "./driver-release.ts";

const PROGRESS_INTERVAL_MS = 250;
/** At the root of the installed folder: a file added inside the macOS app would break its signature. */
const MARKER = ".mirador-release.json";

export interface DriverInstallerOptions {
  dataDir: string;
  onChange: () => void;
  platform?: NodeJS.Platform;
  arch?: string;
  /** What to install instead of the pinned release for this system. */
  release?: DriverPackage | null;
}

export const computerFolder = (dataDir: string) => join(dataDir, "computer");

/** The same for every version, so that macOS permissions and a path the user picked stay good. */
export const driverFolder = (dataDir: string) => join(computerFolder(dataDir), "driver");

/** Windows' own tar reads zip files, which the tar of Git Bash, often first on PATH, does not. */
export function unpackCommand(platform: NodeJS.Platform, environment: Record<string, string | undefined>, archive: string, folder: string, topFolders: number) {
  const tar = platform === "win32" ? join(environment.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  return [tar, "-xf", archive, "-C", folder, ...(topFolders > 0 ? ["--strip-components", String(topFolders)] : [])];
}

const exists = async (path: string) => (await stat(path).catch(() => null)) !== null;

const removeFolder = (path: string) => rm(path, { recursive: true, force: true });

function problemFrom(error: unknown): HostProblem {
  const described = diskFullOr(error);
  if (described instanceof HostProblemError) return described.problem;
  return { code: "settings-item-failed", name: "cua-driver", cause: described instanceof Error ? described.message : String(described) };
}

/** Downloads cua-driver into the data folder, and takes it away again. */
export class DriverInstaller {
  /** Where the driver's program is once it is installed; null where it has no version for this system. */
  readonly program: string | null;
  readonly downloadBytes: number;
  private current: DriverStatus;
  private run: { abort: AbortController; finished: Promise<void> } | null = null;
  private progressFlush: Timer | null = null;
  private readonly platform: NodeJS.Platform;
  private readonly release: DriverPackage | null;
  private readonly folder: string;
  private readonly unpackingFolder: string;
  private readonly downloadFolder: string;

  constructor(private readonly options: DriverInstallerOptions) {
    this.platform = options.platform ?? process.platform;
    this.release = options.release === undefined ? driverPackage(this.platform, options.arch ?? process.arch) : options.release;
    this.current = this.release ? { state: "not-installed" } : { state: "unsupported" };
    this.folder = driverFolder(options.dataDir);
    this.program = this.release && join(this.folder, this.release.executable);
    this.downloadBytes = this.release?.size ?? 0;
    this.unpackingFolder = `${this.folder}.unpacking`;
    this.downloadFolder = join(computerFolder(options.dataDir), "download");
  }

  status() {
    return this.current;
  }

  executable() {
    return this.current.state === "installed" ? this.program : null;
  }

  /** Reads what an earlier install left, once at the host's start. */
  async load() {
    if (!this.release || this.run) return;
    this.show((await this.isOnDisk(this.release)) ? { state: "installed", version: this.release.version } : { state: "not-installed" });
  }

  install(): Promise<void> {
    const { release } = this;
    if (!release || this.current.state === "installed") return Promise.resolve();
    if (this.run?.abort.signal.aborted) return this.run.finished.then(() => this.install());
    if (this.run) return this.run.finished;
    const abort = new AbortController();
    this.current = { state: "installing", done: 0, total: release.size };
    const finished = this.installAndReport(release, abort.signal);
    this.run = { abort, finished };
    this.changed();
    return finished;
  }

  cancel() {
    this.run?.abort.abort();
  }

  async remove() {
    if (!this.release) return;
    this.cancel();
    await this.run?.finished;
    await this.takeAwayInstalled();
    await Promise.all([this.unpackingFolder, this.downloadFolder].map(removeFolder));
    this.show({ state: "not-installed" });
  }

  private async installAndReport(release: DriverPackage, signal: AbortSignal) {
    let outcome: DriverStatus;
    try {
      await this.fetchAndUnpack(release, signal);
      outcome = { state: "installed", version: release.version };
    } catch (error) {
      outcome = signal.aborted ? { state: "not-installed" } : { state: "failed", problem: problemFrom(error) };
    }
    this.run = null;
    this.show(outcome);
  }

  private async fetchAndUnpack(release: DriverPackage, signal: AbortSignal) {
    const archive = join(this.downloadFolder, release.file);
    try {
      await rm(archive, { force: true });
      const download = { url: release.url, destination: archive, size: release.size, checksum: { sha256: release.sha256 } };
      await downloadFile(download, signal, (done) => this.progress(done, release.size));
      signal.throwIfAborted();
      await removeFolder(this.unpackingFolder);
      await mkdir(this.unpackingFolder, { recursive: true });
      await this.unpack(release, archive, signal);
      await writeFile(join(this.unpackingFolder, MARKER), JSON.stringify({ version: release.version, sha256: release.sha256 }));
      signal.throwIfAborted();
      await this.takeAwayInstalled();
      await renameWhenFree(this.unpackingFolder, this.folder);
    } finally {
      await Promise.allSettled([removeFolder(this.unpackingFolder), rm(archive, { force: true })]);
    }
  }

  private async unpack(release: DriverPackage, archive: string, signal: AbortSignal) {
    const command = unpackCommand(this.platform, process.env, archive, this.unpackingFolder, release.topFolders);
    const tar = Bun.spawn(command, { stdout: "ignore", stderr: "pipe", signal, windowsHide: true });
    const [errors, exitCode] = await Promise.all([new Response(tar.stderr).text(), tar.exited]);
    signal.throwIfAborted();
    if (exitCode !== 0) throw new HostProblemError({ code: "engine-command-failed", command: "tar -xf", lastError: errors.trim().split("\n").at(-1)!, exitCode });
  }

  /** Renamed first, as a removal stopped part way could leave the marker beside half a program. */
  private async takeAwayInstalled() {
    const aside = `${this.folder}.old`;
    await removeFolder(aside);
    if (await exists(this.folder)) await renameWhenFree(this.folder, aside);
    await removeFolder(aside).catch(() => {});
  }

  private async isOnDisk(release: DriverPackage) {
    const marker = await readFile(join(this.folder, MARKER), "utf8")
      .then((text) => JSON.parse(text))
      .catch(() => null);
    return marker?.version === release.version && marker?.sha256 === release.sha256 && (await exists(join(this.folder, release.executable)));
  }

  /** Sent at most every quarter second, as a download reports every chunk. */
  private progress(done: number, total: number) {
    this.current = { state: "installing", done, total };
    this.progressFlush ??= setTimeout(() => this.changed(), PROGRESS_INTERVAL_MS);
  }

  private show(status: DriverStatus) {
    this.current = status;
    this.changed();
  }

  private changed() {
    if (this.progressFlush) clearTimeout(this.progressFlush);
    this.progressFlush = null;
    this.options.onChange();
  }
}
