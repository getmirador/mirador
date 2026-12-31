import { describe, expect, test } from "bun:test";
import type { BackgroundHost } from "../desktop/src/core/background-host.ts";
import { HostSupervisor } from "../desktop/src/core/host-supervisor.ts";
import type { PidFile, ProcessTable } from "../desktop/src/core/processes.ts";
import { defaultSettings, type DesktopSettings } from "../desktop/src/core/settings.ts";

const HOST_COMMAND = "/bun/bin/bun host/main.ts";

class World {
  answering = false;
  pausesUntilAnswering: number | null = null;
  pidOnDisk: number | null = null;
  processes = new Map<number, string>();
  nextPid = 1000;
  agentLoaded = false;
  settings: DesktopSettings = defaultSettings({ hostDirectory: "/repo", bun: "/bun/bin/bun" });
  events: string[] = [];
  spawnedHostsDieImmediately = false;
  agentFailsToLoad = false;
  exits: ((exitCode: number | null) => void)[] = [];
  pauses: number[] = [];
  now = 0;
  duringPause = (_milliseconds: number) => {};

  crash(pid: number, exitCode: number | null = 1) {
    this.processes.delete(pid);
    this.answering = false;
    this.pauses = [];
    this.exits[pid - 1000]!(exitCode);
  }

  addExternalHost() {
    this.answering = true;
    this.processes.set(77, HOST_COMMAND);
  }

  supervisor() {
    const world = this;
    const processes: ProcessTable = {
      commandLine: (pid) => world.processes.get(pid) ?? null,
      terminate(pid) {
        world.events.push(`terminate ${pid}`);
        world.processes.delete(pid);
        world.answering = false;
        queueMicrotask(() => world.exits[pid - 1000]?.(1));
      },
    };
    const pidFile: PidFile = {
      read: () => world.pidOnDisk,
      write(pid) {
        world.pidOnDisk = pid;
      },
      clear() {
        world.pidOnDisk = null;
      },
    };
    const background: BackgroundHost = {
      isLoaded: async () => world.agentLoaded,
      async ensureLoaded() {
        world.events.push("load agent");
        if (world.agentFailsToLoad) throw new Error("bootstrap failed");
        world.agentLoaded = true;
        world.answering = true;
      },
      async restart() {
        world.events.push("kickstart");
      },
      async remove() {
        world.events.push("remove agent");
        world.agentLoaded = false;
        world.answering = false;
      },
      async stopBeforeUpdate() {
        world.events.push("stop agent for update");
        world.answering = false;
      },
    };
    return new HostSupervisor({
      port: 4600,
      logPath: "/data/logs/host.log",
      settings: {
        current: () => world.settings,
        update(patch) {
          world.settings = { ...world.settings, ...patch };
          return world.settings;
        },
      },
      hostAnswers: async () => world.answering,
      spawnHost(_settings, exited) {
        world.exits.push(exited);
        const pid = world.nextPid++;
        world.events.push(`spawn ${pid}`);
        if (!world.spawnedHostsDieImmediately) world.processes.set(pid, HOST_COMMAND);
        world.pausesUntilAnswering = 1;
        return pid;
      },
      processes,
      pidFile,
      background,
      now: () => world.now,
      pause: async (milliseconds) => {
        world.pauses.push(milliseconds);
        world.duringPause(milliseconds);
        if (world.pausesUntilAnswering === null) return;
        world.pausesUntilAnswering -= 1;
        if (world.pausesUntilAnswering <= 0) {
          world.pausesUntilAnswering = null;
          world.answering = true;
        }
      },
    });
  }
}

describe("host supervisor", () => {
  test("starts and owns a host when nothing answers", async () => {
    const world = new World();
    const supervisor = world.supervisor();
    expect(await supervisor.start()).toBe("owned");
    expect(world.events).toEqual(["spawn 1000"]);
    expect(world.pidOnDisk).toBe(1000);
  });

  test("uses a host that already answers without owning it", async () => {
    const world = new World();
    world.addExternalHost();
    const supervisor = world.supervisor();
    expect(await supervisor.start()).toBe("external");
    expect(world.events).toEqual([]);
    expect(world.pidOnDisk).toBeNull();
  });

  test("recognises its own host again after a relaunch through the recorded pid", async () => {
    const world = new World();
    world.answering = true;
    world.processes.set(321, HOST_COMMAND);
    world.pidOnDisk = 321;
    expect(await world.supervisor().start()).toBe("owned");
    expect(world.events).toEqual([]);
  });

  test("forgets a recorded pid whose process is gone and treats the answering host as not its own", async () => {
    const world = new World();
    world.answering = true;
    world.pidOnDisk = 321;
    expect(await world.supervisor().status()).toBe("external");
    expect(world.pidOnDisk).toBeNull();
  });

  test("forgets a recorded pid that now belongs to an unrelated process and never signals it", async () => {
    const world = new World();
    world.addExternalHost();
    world.processes.set(321, "/usr/bin/vim notes.txt");
    world.pidOnDisk = 321;
    const supervisor = world.supervisor();
    expect(await supervisor.status()).toBe("external");
    expect(supervisor.terminateOwned()).toBe(false);
    expect(world.events).toEqual([]);
    expect(world.processes.has(321)).toBe(true);
  });

  test("does not spawn a second host while the first is still starting", async () => {
    const world = new World();
    world.processes.set(321, '/bin/zsh -ilc exec "$0" "$@" /bun/bin/bun host/main.ts');
    world.pidOnDisk = 321;
    world.pausesUntilAnswering = 1;
    expect(await world.supervisor().start()).toBe("owned");
    expect(world.events).toEqual([]);
  });

  test("quitting terminates only the recorded host and forgets it", async () => {
    const world = new World();
    world.addExternalHost();
    const supervisor = world.supervisor();
    expect(supervisor.terminateOwned()).toBe(false);
    expect(world.events).toEqual([]);

    world.answering = false;
    world.processes.clear();
    await supervisor.start();
    expect(supervisor.terminateOwned()).toBe(true);
    expect(world.events).toEqual(["spawn 1000", "terminate 1000"]);
    expect(world.pidOnDisk).toBeNull();
  });

  test("refuses to restart a host it does not own", async () => {
    const world = new World();
    world.addExternalHost();
    await expect(world.supervisor().restart()).rejects.toThrow("did not start the host");
    expect(world.events).toEqual([]);
  });

  test("restarts an owned host by stopping it and spawning a new one", async () => {
    const world = new World();
    const supervisor = world.supervisor();
    await supervisor.start();
    expect(await supervisor.restart()).toBe("owned");
    expect(world.events).toEqual(["spawn 1000", "terminate 1000", "spawn 1001"]);
    expect(world.pidOnDisk).toBe(1001);
  });

  test("starts an owned host again that exited asking for it, as one on Windows restarts", async () => {
    const world = new World();
    const supervisor = world.supervisor();
    await supervisor.start();
    world.crash(1000, 75);
    await Bun.sleep(0);
    expect(world.events).toEqual(["spawn 1000", "spawn 1001"]);
    expect(world.pidOnDisk).toBe(1001);
    expect(await supervisor.status()).toBe("owned");
  });

  describe("a host that crashes", () => {
    const waitsBetweenCrashes = (world: World) => world.pauses.filter((milliseconds) => milliseconds >= 1_000);

    async function startedHost() {
      const world = new World();
      const supervisor = world.supervisor();
      await supervisor.start();
      return { world, supervisor };
    }

    test.each([1, null])("is started again after a moment (exit code %p)", async (exitCode) => {
      const { world, supervisor } = await startedHost();
      world.crash(1000, exitCode);
      await Bun.sleep(0);
      expect(waitsBetweenCrashes(world)).toEqual([1_000]);
      expect(world.events).toEqual(["spawn 1000", "spawn 1001"]);
      expect(world.pidOnDisk).toBe(1001);
      expect(await supervisor.status()).toBe("owned");
    });

    test("is tried again, less and less often, until it stays up", async () => {
      const { world, supervisor } = await startedHost();
      world.spawnedHostsDieImmediately = true;
      world.duringPause = (milliseconds) => {
        if (milliseconds >= 1_000 && world.nextPid === 1005) world.spawnedHostsDieImmediately = false;
        if (world.spawnedHostsDieImmediately) world.pausesUntilAnswering = null;
      };
      world.crash(1000);
      await Bun.sleep(0);
      expect(waitsBetweenCrashes(world)).toEqual([1_000, 5_000, 15_000, 60_000, 60_000]);
      expect(await supervisor.status()).toBe("owned");
      expect(world.pidOnDisk).toBe(1005);
    });

    test("waits longer when it crashes again soon, and only a moment once it ran for a while", async () => {
      const { world } = await startedHost();
      world.crash(1000);
      await Bun.sleep(0);
      world.now += 30_000;
      world.crash(1001);
      await Bun.sleep(0);
      expect(waitsBetweenCrashes(world)).toEqual([5_000]);
      world.now += 10 * 60_000;
      world.crash(1002);
      await Bun.sleep(0);
      expect(waitsBetweenCrashes(world)).toEqual([1_000]);
      expect(world.pidOnDisk).toBe(1003);
    });

    test("is started again when it crashes after a restart it asked for", async () => {
      const { world } = await startedHost();
      world.crash(1000, 75);
      await Bun.sleep(0);
      world.crash(1001);
      await Bun.sleep(0);
      expect(world.events).toEqual(["spawn 1000", "spawn 1001", "spawn 1002"]);
      expect(waitsBetweenCrashes(world)).toEqual([1_000]);
    });

    test("is tried again when the one a restart asked for ends before it answers", async () => {
      const { world, supervisor } = await startedHost();
      world.spawnedHostsDieImmediately = true;
      world.duringPause = (milliseconds) => {
        if (milliseconds >= 1_000) world.spawnedHostsDieImmediately = false;
        if (world.spawnedHostsDieImmediately) world.pausesUntilAnswering = null;
      };
      world.crash(1000, 75);
      await Bun.sleep(0);
      expect(waitsBetweenCrashes(world)).toEqual([1_000]);
      expect(world.events).toEqual(["spawn 1000", "spawn 1001", "spawn 1002"]);
      expect(await supervisor.status()).toBe("owned");
    });

    /** Runs `act` once, while the app waits for the host it started again to answer. */
    const whileItStarts = (world: World, act: () => void) => {
      world.duringPause = (milliseconds) => {
        if (milliseconds >= 1_000) return;
        world.duringPause = () => {};
        world.pausesUntilAnswering = null;
        act();
      };
    };

    test("restarted from the tray while it starts again, leaves one host, which is started again when it crashes too", async () => {
      const { world, supervisor } = await startedHost();
      whileItStarts(world, () => void supervisor.restart());
      world.crash(1000);
      await Bun.sleep(0);
      expect(world.events).toEqual(["spawn 1000", "spawn 1001", "terminate 1001", "spawn 1002"]);
      expect(world.pidOnDisk).toBe(1002);
      expect(await supervisor.status()).toBe("owned");
      world.crash(1002);
      await Bun.sleep(0);
      expect(world.events.slice(4)).toEqual(["spawn 1003"]);
      expect(waitsBetweenCrashes(world)).toEqual([1_000]);
      expect(await supervisor.status()).toBe("owned");
    });

    test("stays down when the app quits while it starts again", async () => {
      const { world, supervisor } = await startedHost();
      whileItStarts(world, () => void supervisor.terminateOwned());
      world.crash(1000);
      await Bun.sleep(0);
      expect(world.events).toEqual(["spawn 1000", "spawn 1001", "terminate 1001"]);
      expect(world.pidOnDisk).toBeNull();
    });

    test("gives way to the background host turned on while it starts again", async () => {
      const { world, supervisor } = await startedHost();
      whileItStarts(world, () => void supervisor.enableBackground());
      world.crash(1000);
      await Bun.sleep(0);
      expect(world.events).toEqual(["spawn 1000", "spawn 1001", "terminate 1001", "load agent"]);
      expect(await supervisor.status()).toBe("background");
    });

    test("stays down when it stopped because it was asked to", async () => {
      const { world, supervisor } = await startedHost();
      world.crash(1000, 0);
      await Bun.sleep(0);
      expect(world.events).toEqual(["spawn 1000"]);
      await supervisor.start();
      supervisor.terminateOwned();
      await Bun.sleep(0);
      expect(world.events).toEqual(["spawn 1000", "spawn 1001", "terminate 1001"]);
    });

    test("stays down when the app quits before it is started again", async () => {
      const { world, supervisor } = await startedHost();
      world.duringPause = () => void supervisor.terminateOwned();
      world.crash(1000);
      await Bun.sleep(0);
      expect(world.events).toEqual(["spawn 1000"]);
    });

    test("is left alone when another host answers meanwhile", async () => {
      const { world, supervisor } = await startedHost();
      world.duringPause = () => world.addExternalHost();
      world.crash(1000);
      await Bun.sleep(0);
      expect(world.events).toEqual(["spawn 1000"]);
      expect(await supervisor.status()).toBe("external");
    });
  });

  test("reports a host that dies right after starting", async () => {
    const world = new World();
    world.spawnedHostsDieImmediately = true;
    await expect(world.supervisor().start()).rejects.toThrow("exited right after starting. Its log is /data/logs/host.log");
    expect(world.pidOnDisk).toBeNull();
  });

  describe("background mode", () => {
    test("turning it on refuses while a host it does not own answers", async () => {
      const world = new World();
      world.addExternalHost();
      await expect(world.supervisor().enableBackground()).rejects.toThrow("did not start already answers on port 4600");
      expect(world.settings.hostRunsInBackground).toBe(false);
      expect(world.events).toEqual([]);
    });

    test("turning it on stops the owned host before the agent takes the port", async () => {
      const world = new World();
      const supervisor = world.supervisor();
      await supervisor.start();
      await supervisor.enableBackground();
      expect(world.events).toEqual(["spawn 1000", "terminate 1000", "load agent"]);
      expect(world.settings.hostRunsInBackground).toBe(true);
      expect(await supervisor.status()).toBe("background");
    });

    test("turning it on with no host running just loads the agent", async () => {
      const world = new World();
      await world.supervisor().enableBackground();
      expect(world.events).toEqual(["load agent"]);
    });

    test("a failed load falls back to an owned host and leaves the setting off", async () => {
      const world = new World();
      world.agentFailsToLoad = true;
      await expect(world.supervisor().enableBackground()).rejects.toThrow("bootstrap failed");
      expect(world.settings.hostRunsInBackground).toBe(false);
      expect(world.events).toEqual(["load agent", "remove agent", "spawn 1000"]);
    });

    test("turning it off removes the agent and takes the host over itself", async () => {
      const world = new World();
      const supervisor = world.supervisor();
      await supervisor.enableBackground();
      world.events.length = 0;
      await supervisor.disableBackground();
      expect(world.events).toEqual(["remove agent", "spawn 1000"]);
      expect(world.settings.hostRunsInBackground).toBe(false);
      expect(await supervisor.status()).toBe("owned");
    });

    test("restarts through launchd and never signals a pid", async () => {
      const world = new World();
      const supervisor = world.supervisor();
      await supervisor.enableBackground();
      world.events.length = 0;
      expect(await supervisor.restart()).toBe("background");
      expect(world.events).toEqual(["kickstart"]);
    });

    test("stops a background host running the app's own copy before an update, and no other host", async () => {
      const world = new World();
      const supervisor = world.supervisor();
      await supervisor.stopBackgroundBeforeUpdate(true);
      await supervisor.enableBackground();
      world.events.length = 0;
      await supervisor.stopBackgroundBeforeUpdate(false);
      expect(world.events).toEqual([]);
      await supervisor.stopBackgroundBeforeUpdate(true);
      expect(world.events).toEqual(["stop agent for update"]);
    });

    test("quitting leaves a background host running", async () => {
      const world = new World();
      const supervisor = world.supervisor();
      await supervisor.enableBackground();
      expect(supervisor.terminateOwned()).toBe(false);
      expect(world.answering).toBe(true);
    });

    test("starting in background mode loads the agent when nothing answers", async () => {
      const world = new World();
      world.settings = { ...world.settings, hostRunsInBackground: true };
      expect(await world.supervisor().start()).toBe("background");
      expect(world.events).toEqual(["load agent"]);
    });
  });
});
