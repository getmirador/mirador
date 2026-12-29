import type { Subprocess } from "bun";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIRADOR_VERSION } from "../../shared/version.ts";
import { computerFolder } from "./driver-installer.ts";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const IDLE_STOP_MS = 10 * 60_000;
const CALL_TIMEOUT_MS = 2 * 60_000;
const START_TIMEOUT_MS = 30_000;
const EXIT_GRACE_MS = 2_000;
/** A freshly downloaded app can take long to start for the first time. */
const INTERRUPTED_START_GRACE_MS = 10_000;
const LAST_OUTPUT_GRACE_MS = 500;
const POLL_MS = 20;
const DAEMON_WATCH_MS = 250;
const USER_SESSION_TIMEOUT_MS = 2_000;
const KEPT_ERROR_CHARACTERS = 2_000;

/** Inherited, these would let the driver act without asking, or take it for part of another app. */
const REMOVED_VARIABLES = new Set(["CUA_DRIVER_PERMISSION_MODE", "CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "CUA_DRIVER_EMBEDDED"]);
const DESKTOP_VARIABLES = new Set([
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_SESSION_TYPE",
  "XDG_CURRENT_DESKTOP",
  "SWAYSOCK",
  "NIRI_SOCKET",
  "HYPRLAND_INSTANCE_SIGNATURE",
]);

export interface DriverResult {
  isError: boolean;
  text: string;
  images: { data: string; mimeType: string }[];
  data: Record<string, unknown>;
}

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ComputerDriverOptions {
  dataDir: string;
  program: string;
  /** Before the driver's own arguments, for a program that an interpreter runs. */
  programArguments?: string[];
  platform?: NodeJS.Platform;
  environment?: Record<string, string | undefined>;
  idleStopMs?: number;
  startTimeoutMs?: number;
}

export class NoDesktopSessionError extends Error {
  constructor() {
    super("There is no desktop session on this computer to control: neither DISPLAY nor WAYLAND_DISPLAY is set.");
  }
}

export class DriverStoppedError extends Error {}

const stoppedOnPurpose = () => new DriverStoppedError("The computer driver was stopped.");

const stoppedByItself = (lastError?: string) => new DriverStoppedError(["The computer driver stopped", lastError].filter(Boolean).join(": "));

interface Program {
  command: string[];
  env: Record<string, string>;
  cwd: string;
}

interface RpcMessage {
  id?: number | string | null;
  method?: string;
  result?: unknown;
  error?: { message?: string };
}

interface ToolReply {
  content?: { type: string; text?: string; data?: string; mimeType?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function goneWithin(pid: number, ms: number) {
  const giveUpAt = Date.now() + ms;
  while (isRunning(pid) && Date.now() < giveUpAt) await Bun.sleep(POLL_MS);
  return !isRunning(pid);
}

function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abandon = () => reject(signal.reason);
    signal.addEventListener("abort", abandon, { once: true });
    if (signal.aborted) abandon();
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abandon));
  });
}

const settlesWithin = (promise: Promise<unknown>, ms: number) => Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);

async function exitOf(child: Subprocess) {
  if (!(await settlesWithin(child.exited, EXIT_GRACE_MS))) child.kill("SIGKILL");
  await child.exited;
}

const spawnSilent = ({ command, env, cwd }: Program, args: string[]) => Bun.spawn([...command, ...args], { env, cwd, stdio: ["ignore", "ignore", "ignore"], windowsHide: true });

const removeFolder = (folder: string) => rm(folder, { recursive: true, force: true });

const accepts = (socketPath: string) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(socketPath);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

/** Lines of a stream; a screenshot's line comes in many chunks, so only a new chunk is searched for its end. */
async function* linesOf(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let unfinished: string[] = [];
  for await (const chunk of stream) {
    const [first, ...others] = decoder.decode(chunk, { stream: true }).split("\n");
    unfinished.push(first!);
    if (others.length === 0) continue;
    const next = others.pop()!;
    yield unfinished.join("");
    yield* others;
    unfinished = [next];
  }
}

function messageIn(line: string): RpcMessage | null {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

async function outputWithin(command: string[], env: Record<string, string>, ms: number) {
  try {
    const child = Bun.spawn(command, { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    return await unlessAborted(new Response(child.stdout).text(), AbortSignal.timeout(ms)).finally(() => child.kill("SIGKILL"));
  } catch {
    return "";
  }
}

const unquoted = (value: string) => (value.startsWith("$'") && value.endsWith("'") ? value.slice(2, -1).replace(/\\(.)/g, "$1") : value);

/** What the user's systemd knows of the desktop, for a host started outside it, as a service or over ssh. */
async function userSessionDesktop(env: Record<string, string>): Promise<Record<string, string>> {
  const printed = await outputWithin(["systemctl", "--user", "show-environment"], env, USER_SESSION_TIMEOUT_MS);
  const variables = printed.split("\n").flatMap((line) => {
    const [, name, value] = line.match(/^(\w+)=(.*)$/) ?? [];
    return name && DESKTOP_VARIABLES.has(name) ? [[name, unquoted(value!)]] : [];
  });
  return Object.fromEntries(variables);
}

const hasDisplay = (env: Record<string, string>) => Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);

async function onLinuxDesktop(env: Record<string, string>): Promise<Record<string, string>> {
  const desktop = hasDisplay(env) ? env : { ...env, ...(await userSessionDesktop(env)) };
  if (!hasDisplay(desktop)) throw new NoDesktopSessionError();
  return desktop.WAYLAND_DISPLAY ? { ...desktop, CUA_DRIVER_RS_ENABLE_WAYLAND: "1" } : desktop;
}

function driverEnvironment(inherited: Record<string, string | undefined>, home: string): Record<string, string> {
  const kept = Object.entries(inherited).filter((entry): entry is [string, string] => entry[1] !== undefined && !REMOVED_VARIABLES.has(entry[0].toUpperCase()));
  return {
    ...Object.fromEntries(kept),
    CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
    CUA_DRIVER_RS_UPDATE_CHECK: "0",
    DO_NOT_TRACK: "1",
    /** Without it, the driver takes no screenshot on macOS until its own command, which only works in cua's app, has had macOS ask. */
    CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT: "1",
    /** The driver's own 10-minute hold starts on setup checks and end_session too; ComputerControl holds the display only while a turn uses it. */
    CUA_DRIVER_KEEP_DISPLAY_AWAKE: "0",
    CUA_DRIVER_RS_HOME: home,
    CUA_DRIVER_TELEMETRY_HOME: home,
  };
}

function resultOf({ content = [], structuredContent, isError }: ToolReply): DriverResult {
  return {
    isError: isError === true,
    text: content.flatMap(({ type, text }) => (type === "text" ? [text!] : [])).join("\n"),
    images: content.flatMap(({ type, data, mimeType }) => (type === "image" ? [{ data: data!, mimeType: mimeType! }] : [])),
    data: structuredContent ?? {},
  };
}

/** The `mcp` program, spoken to in newline-delimited JSON-RPC on its pipes. */
class McpChild {
  private readonly child: Subprocess<"pipe", "pipe", "pipe">;
  private readonly pending = new Map<RpcMessage["id"], PromiseWithResolvers<unknown>>();
  private lastId = 0;
  private lastErrors = "";
  private failure: Error | null = null;
  readonly ended: Promise<void>;

  constructor({ command, env, cwd }: Program, args: string[]) {
    this.child = Bun.spawn([...command, ...args], { env, cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
    const errorsKept = this.keepLastErrors();
    this.ended = Promise.race([this.receiveMessages(), this.child.exited.then(() => Bun.sleep(LAST_OUTPUT_GRACE_MS))])
      .catch(() => {})
      .then(async () => {
        await settlesWithin(errorsKept, LAST_OUTPUT_GRACE_MS);
        this.fail(stoppedByItself(this.lastErrors.trim().split("\n").at(-1)));
      });
  }

  get hasEnded() {
    return this.failure !== null || this.child.exitCode !== null || this.child.signalCode !== null || !isRunning(this.child.pid);
  }

  async handshake() {
    await this.request("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "mirador", version: MIRADOR_VERSION } });
    this.send({ method: "notifications/initialized" });
  }

  request(method: string, params: object) {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.lastId;
    const reply = Promise.withResolvers<unknown>();
    this.pending.set(id, reply);
    this.send({ id, method, params });
    return reply.promise;
  }

  /** An abandoned call's program is killed at once: it may not read the end of its input until the call is over. */
  async end(abandoned: boolean) {
    this.fail(stoppedOnPurpose());
    if (abandoned) this.child.kill("SIGKILL");
    else await Promise.resolve(this.child.stdin.end()).catch(() => {});
    await exitOf(this.child);
  }

  /** A write to a program that just died may fail; `ended` reports the death. */
  private send(message: object) {
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      Promise.resolve(this.child.stdin.flush()).catch(() => {});
    } catch {}
  }

  private async receiveMessages() {
    for await (const line of linesOf(this.child.stdout)) this.receive(line);
  }

  private receive(line: string) {
    const message = messageIn(line);
    if (!message) return;
    if (message.method !== undefined) return this.refuse(message.id);
    const reply = this.pending.get(message.id);
    if (!reply) return;
    this.pending.delete(message.id);
    if (message.error) reply.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
    else reply.resolve(message.result);
  }

  private refuse(requestId: RpcMessage["id"]) {
    if (requestId === undefined || requestId === null) return;
    this.send({ id: requestId, error: { code: -32601, message: "Method not found" } });
  }

  private async keepLastErrors() {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of this.child.stderr) this.lastErrors = (this.lastErrors + decoder.decode(chunk, { stream: true })).slice(-KEPT_ERROR_CHARACTERS);
    } catch {}
  }

  /** Rejects the open requests, and those to come, with the first reason given. */
  fail(reason: Error) {
    this.failure ??= reason;
    this.pending.forEach(({ reject }) => reject(this.failure));
    this.pending.clear();
  }
}

/** macOS: `serve`, which moves itself to a new process, and the private folder holding its socket. */
class MacDaemon {
  readonly socket: string;
  private readonly pidFile: string;
  private readonly launcher: Subprocess;
  private pid: number | null = null;

  /** The folder is in the system's temp folder, as a unix socket's path must stay under 104 bytes. */
  static async start(program: Program, signal: AbortSignal) {
    const folder = await mkdtemp(join(tmpdir(), "cua-"));
    let daemon: MacDaemon | null = null;
    try {
      daemon = new MacDaemon(program, folder);
      await daemon.untilServing(signal);
      return daemon;
    } catch (error) {
      await (daemon ? daemon.stop() : removeFolder(folder));
      throw error;
    }
  }

  private constructor(
    private readonly program: Program,
    private readonly folder: string,
  ) {
    this.socket = join(folder, "driver.sock");
    this.pidFile = join(folder, "driver.pid");
    this.launcher = spawnSilent(program, ["serve", "--no-permissions-gate", "--socket", this.socket, "--pid-file", this.pidFile]);
  }

  get hasDied() {
    return this.pid !== null && !isRunning(this.pid);
  }

  async stop() {
    if (this.pid === null) await this.untilServing(AbortSignal.timeout(INTERRUPTED_START_GRACE_MS)).catch(() => {});
    this.pid ??= await this.readPid();
    if (this.pid !== null && isRunning(this.pid)) await this.stopServing(this.pid);
    this.launcher.kill("SIGKILL");
    await this.launcher.exited;
    await removeFolder(this.folder);
  }

  private async untilServing(signal: AbortSignal) {
    while (true) {
      signal.throwIfAborted();
      const failure = this.launcher.exitCode || this.launcher.signalCode;
      if (failure) throw new DriverStoppedError(`The computer driver did not start: serve ended with ${failure}`);
      const pid = await this.readPid();
      if (pid !== null && (await accepts(this.socket))) {
        this.pid = pid;
        return;
      }
      await Bun.sleep(POLL_MS);
    }
  }

  private async readPid() {
    const pid = Number((await readFile(this.pidFile, "utf8").catch(() => "")).trim());
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  }

  private async stopServing(pid: number) {
    try {
      await exitOf(spawnSilent(this.program, ["stop", "--socket", this.socket, "--expected-pid", String(pid)]));
    } catch {}
    if (await goneWithin(pid, EXIT_GRACE_MS)) return;
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
    await goneWithin(pid, EXIT_GRACE_MS);
  }
}

/** A started driver: the `mcp` program calls go to, and on macOS the daemon behind it. */
class RunningDriver {
  private ending: Promise<void> | null = null;
  private readonly daemonWatch: Timer | null;

  /** macOS can quit the daemon while `mcp` lives on, which would then start one of its own at the next call. */
  constructor(
    private readonly mcp: McpChild,
    private readonly daemon: MacDaemon | null,
  ) {
    this.daemonWatch = daemon && setInterval(() => daemon.hasDied && this.endAfterDaemonQuit(), DAEMON_WATCH_MS);
    void mcp.ended.then(() => this.end());
  }

  get isUsable() {
    return !this.ending && !this.mcp.hasEnded && !this.daemon?.hasDied;
  }

  callTool(name: string, args: Record<string, unknown>) {
    return this.mcp.request("tools/call", { name, arguments: args }) as Promise<ToolReply>;
  }

  end({ abandoned = false } = {}) {
    this.ending ??= this.shutDown(abandoned);
    return this.ending;
  }

  private endAfterDaemonQuit() {
    this.mcp.fail(stoppedByItself());
    void this.end({ abandoned: true });
  }

  private async shutDown(abandoned: boolean) {
    if (this.daemonWatch) clearInterval(this.daemonWatch);
    await this.mcp.end(abandoned);
    await this.daemon?.stop();
  }
}

/** Starts cua-driver when a tool is called, calls one tool at a time, and stops it once it is idle. */
export class ComputerDriver {
  private running: RunningDriver | null = null;
  private starting: Promise<RunningDriver> | null = null;
  private lastTurn: Promise<unknown> = Promise.resolve();
  private retiring: Promise<void> = Promise.resolve();
  private stopping = new AbortController();
  private idleStop: Timer | null = null;
  private unfinishedCalls = 0;

  constructor(private readonly options: ComputerDriverOptions) {}

  call(tool: string, args: Record<string, unknown> = {}, { signal, timeoutMs = CALL_TIMEOUT_MS }: CallOptions = {}): Promise<DriverResult> {
    const cancelled = signal ? AbortSignal.any([signal, this.stopping.signal]) : this.stopping.signal;
    return unlessAborted(this.inTurn(() => this.callInTurn(tool, args, cancelled, timeoutMs)), cancelled);
  }

  /** Forgets what the driver keeps of a session, unless it stopped and forgot it already. */
  async endSession(session: string) {
    const cancelled = this.stopping.signal;
    await this.inTurn(async () => {
      if (this.running?.isUsable) await this.callInTurn("end_session", { session }, cancelled, CALL_TIMEOUT_MS);
    });
  }

  /** Ends the driver, rejecting the calls under way and waiting; resolves once its processes are gone. */
  async stop() {
    this.stopping.abort(stoppedOnPurpose());
    this.stopping = new AbortController();
    this.cancelIdleStop();
    if (this.starting) this.alsoRetiring(this.starting.then((driver) => driver.end()));
    this.starting = null;
    if (this.running) this.retire(this.running, { abandoned: this.unfinishedCalls > 0 });
    await this.retiring;
  }

  private inTurn<T>(work: () => Promise<T>) {
    this.unfinishedCalls++;
    this.cancelIdleStop();
    const turn = this.lastTurn.then(work);
    this.lastTurn = turn.catch(() => {}).finally(() => this.stopOnceIdle());
    return turn;
  }

  private async callInTurn(tool: string, args: Record<string, unknown>, cancelled: AbortSignal, timeoutMs: number) {
    cancelled.throwIfAborted();
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(timeoutMs)]);
    const driver = await unlessAborted(this.runningDriver(), signal);
    signal.throwIfAborted();
    try {
      return resultOf(await unlessAborted(driver.callTool(tool, args), signal));
    } catch (error) {
      // Not every way cua-driver serves handles requests side by side or honours cancellation: only ending it surely
      // halts an abandoned action and lets the next call through.
      if (signal.aborted) this.retire(driver, { abandoned: true });
      throw error;
    }
  }

  private runningDriver() {
    if (this.running?.isUsable) return Promise.resolve(this.running);
    if (this.starting) return this.starting;
    const starting = this.start();
    this.starting = starting;
    const forget = () => {
      if (this.starting === starting) this.starting = null;
    };
    void starting.then(forget, forget);
    return starting;
  }

  private async start() {
    const stopped = this.stopping.signal;
    if (this.running) this.retire(this.running);
    await this.retiring;
    stopped.throwIfAborted();
    const driver = await this.launch(AbortSignal.any([stopped, AbortSignal.timeout(this.options.startTimeoutMs ?? START_TIMEOUT_MS)]));
    if (stopped.aborted) await driver.end();
    stopped.throwIfAborted();
    this.running = driver;
    return driver;
  }

  private async launch(signal: AbortSignal) {
    const program = await this.prepareProgram();
    const daemon = this.platform === "darwin" ? await MacDaemon.start(program, signal) : null;
    let mcp: McpChild | null = null;
    try {
      mcp = new McpChild(program, daemon ? ["mcp", "--socket", daemon.socket] : ["mcp"]);
      await unlessAborted(mcp.handshake(), signal);
      return new RunningDriver(mcp, daemon);
    } catch (error) {
      await mcp?.end(true);
      await daemon?.stop();
      throw error;
    }
  }

  private get platform() {
    return this.options.platform ?? process.platform;
  }

  private async prepareProgram(): Promise<Program> {
    const home = join(computerFolder(this.options.dataDir), "home");
    await mkdir(home, { recursive: true });
    const env = driverEnvironment(this.options.environment ?? process.env, home);
    return {
      command: [this.options.program, ...(this.options.programArguments ?? [])],
      env: this.platform === "linux" ? await onLinuxDesktop(env) : env,
      cwd: home,
    };
  }

  private retire(driver: RunningDriver, how?: { abandoned: boolean }) {
    if (this.running === driver) this.running = null;
    this.alsoRetiring(driver.end(how));
  }

  private alsoRetiring(ending: Promise<unknown>) {
    this.retiring = Promise.allSettled([this.retiring, ending]).then(() => {});
  }

  private stopOnceIdle() {
    if (--this.unfinishedCalls > 0) return;
    this.idleStop = setTimeout(() => void this.stop(), this.options.idleStopMs ?? IDLE_STOP_MS);
    this.idleStop.unref();
  }

  private cancelIdleStop() {
    if (this.idleStop) clearTimeout(this.idleStop);
    this.idleStop = null;
  }
}
