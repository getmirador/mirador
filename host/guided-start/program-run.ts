import type { Subprocess } from "bun";
import { killProcessTree } from "../windows-processes.ts";

const GRACE_BEFORE_FORCE_MS = 3_000;
/** What a program left running may hold its output open long after it exited. */
const OUTPUT_AFTER_EXIT_MS = 1_000;

export type ProgramStart = {
  command: string[];
  env: Record<string, string>;
  takesInput?: boolean;
  timeoutMs: number;
  onOutput?: (text: string) => void;
};

export interface ProgramRun {
  /** The exit code, once what it printed is in; null where it was stopped, took too long or could not start. */
  readonly exited: Promise<number | null>;
  write(text: string): void;
  /** Ends it with everything it started, and settles once it is gone. */
  stop(): Promise<void>;
  killNow(): void;
}

type Child = Subprocess<"pipe" | "ignore", "pipe", "pipe">;

function spawned({ command, env, takesInput }: ProgramStart): Child {
  return Bun.spawn(command, {
    env,
    stdin: takesInput ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // A process group of its own, so that all it started can be ended with it; on Windows detached would open a console window.
    detached: process.platform !== "win32",
    windowsHide: true,
  });
}

const neverStarted: ProgramRun = { exited: Promise.resolve(null), write: () => {}, stop: () => Promise.resolve(), killNow: () => {} };

const hasExited = (child: Child) => child.exitCode !== null || child.signalCode !== null;

function signalGroup(child: Child, signal: NodeJS.Signals) {
  try {
    process.kill(-child.pid, signal);
  } catch {}
}

async function endTree(child: Child) {
  if (process.platform === "win32") {
    if (hasExited(child)) return;
    await (await killProcessTree(child.pid)).lateStartersKilled;
  } else {
    signalGroup(child, "SIGTERM");
    await Promise.race([child.exited, Bun.sleep(GRACE_BEFORE_FORCE_MS)]);
    signalGroup(child, "SIGKILL");
  }
  await child.exited;
}

export function runProgram(start: ProgramStart): ProgramRun {
  const { timeoutMs, onOutput = () => {} } = start;
  let child: Child;
  try {
    child = spawned(start);
  } catch (error) {
    onOutput(`${(error as Error).message}\n`);
    return neverStarted;
  }
  let stopped = false;
  let stopping: Promise<void> | null = null;
  const stop = () => {
    stopped = true;
    return (stopping ??= endTree(child));
  };
  const timeLimit = setTimeout(() => void stop(), timeoutMs);
  const readers = [child.stdout, child.stderr].map((stream) => stream.getReader());
  const printed = Promise.all(
    readers.map(async (reader) => {
      const decoder = new TextDecoder();
      try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) onOutput(decoder.decode(chunk.value, { stream: true }));
      } catch {}
    }),
  );
  const exited = child.exited.then(async (code) => {
    clearTimeout(timeLimit);
    await Promise.race([printed, Bun.sleep(OUTPUT_AFTER_EXIT_MS)]);
    readers.forEach((reader) => void reader.cancel().catch(() => {}));
    return stopped || child.signalCode !== null ? null : code;
  });
  return {
    exited,
    write(text) {
      const { stdin } = child;
      if (!stdin || typeof stdin === "number") return;
      try {
        stdin.write(text);
        void Promise.resolve(stdin.flush()).catch(() => {});
      } catch {}
    },
    stop,
    killNow() {
      if (process.platform !== "win32") return signalGroup(child, "SIGKILL");
      if (!hasExited(child)) Bun.spawnSync(["taskkill", "/F", "/T", "/PID", String(child.pid)], { windowsHide: true });
    },
  };
}
