import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckoutPull, NewerVersionWatcher, newerCommits, newerNightly, newerRelease, newerVersionLookup, pullCheckout } from "../host/newer-version.ts";
import { PageRebuilds } from "../host/page-rebuilds.ts";
import { HostRestart } from "../host/restart.ts";
import type { ConversationService } from "../host/conversations.ts";
import type { Hub } from "../host/hub.ts";
import { isNewerBuild, isNewerVersion, isNightly, newerVersionKey, newerVersionLabel, nightlyNumber, updatesUrl, type NewerVersion } from "../shared/newer-version.ts";

describe("comparing versions", () => {
  test("compares each part as a number", () => {
    expect(isNewerVersion("0.3.10", "0.3.9")).toBe(true);
    expect(isNewerVersion("0.4", "0.3.3")).toBe(true);
    expect(isNewerVersion("1.0.0", "0.99.99")).toBe(true);
  });

  test("finds the same or an older version not newer", () => {
    expect(isNewerVersion("0.3.3", "0.3.3")).toBe(false);
    expect(isNewerVersion("0.3.3.0", "0.3.3")).toBe(false);
    expect(isNewerVersion("0.3.2", "0.3.3")).toBe(false);
  });

  test("never finds a tag that is not plain numbers newer", () => {
    expect(isNewerVersion("0.4.0-rc1", "0.3.3")).toBe(false);
    expect(isNewerVersion("nightly", "0.3.3")).toBe(false);
  });

  test("labels a release by its version and commits by their count, and keeps a dismissal to exactly that", () => {
    const release: NewerVersion = { kind: "release", version: "0.4.0", url: "https://github.com/getmirador/mirador/releases/tag/v0.4.0" };
    const commits: NewerVersion = { kind: "checkout", commits: 3, upstream: "origin/main", upstreamCommit: "abc123" };
    expect(newerVersionLabel(release)).toBe("Mirador 0.4.0 is out");
    expect(newerVersionLabel(commits)).toBe("3 new commits on origin/main");
    expect(newerVersionLabel({ ...commits, commits: 1 })).toBe("1 new commit on origin/main");
    expect([newerVersionKey(release), newerVersionKey(commits)]).toEqual(["0.4.0", "abc123"]);
  });
});

describe("comparing nightly builds", () => {
  test("reads a nightly's number, and nothing from any other version", () => {
    expect(nightlyNumber("0.27.0-nightly.2825")).toBe(2825);
    expect(["0.27.0", "0.4.0-rc1", "nightly", "0.27.0-nightly", "0.27.0-nightly.1a", "v0.27.0-nightly.1"].map(nightlyNumber)).toEqual([null, null, null, null, null, null]);
    expect([isNightly("0.27.0-nightly.1"), isNightly("0.27.0")]).toEqual([true, false]);
  });

  test("goes by the number between two nightlies, whatever release they are on the way to", () => {
    expect(isNewerBuild("0.27.0-nightly.10", "0.27.0-nightly.9")).toBe(true);
    expect(isNewerBuild("0.28.0-nightly.11", "0.27.0-nightly.10")).toBe(true);
    expect(isNewerBuild("0.27.0-nightly.9", "0.27.0-nightly.10")).toBe(false);
    expect(isNewerBuild("0.27.0-nightly.9", "0.27.0-nightly.9")).toBe(false);
    expect(isNewerBuild("0.28.0-nightly.9", "0.27.0-nightly.10")).toBe(false);
  });

  test("never offers a nightly a release, nor a release a nightly", () => {
    expect(isNewerBuild("0.28.0", "0.27.0-nightly.10")).toBe(false);
    expect(isNewerBuild("0.28.0-nightly.10", "0.27.0")).toBe(false);
  });

  test("compares two releases as versions", () => {
    expect(isNewerBuild("0.28.0", "0.27.0")).toBe(true);
    expect(isNewerBuild("0.27.0", "0.27.0")).toBe(false);
    expect(isNewerBuild("0.26.0", "0.27.0")).toBe(false);
  });

  test("updates a nightly from the nightly release, and a release from the latest one", () => {
    expect(updatesUrl("0.27.0-nightly.2825")).toBe("https://github.com/getmirador/mirador/releases/download/nightly");
    expect(updatesUrl("0.27.0")).toBe("https://github.com/getmirador/mirador/releases/latest/download");
  });
});

describe("the published nightly", () => {
  const RUNNING = "0.27.0-nightly.10";
  const os = { darwin: "macos", linux: "linux", win32: "win" }[process.platform as "darwin" | "linux" | "win32"];
  const UPDATE_FILE = `stable-${os}-${process.arch}-update.json`;
  let answer: () => Response = () => new Response(null, { status: 404 });
  const asked: string[] = [];
  const github = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      asked.push(new URL(request.url).pathname);
      return answer();
    },
  });
  const address = `http://127.0.0.1:${github.port}/nightly`;
  const source = mkdtempSync(join(tmpdir(), "mirador-nightly-source-"));
  afterAll(() => {
    github.stop(true);
    rmSync(source, { recursive: true, force: true });
  });

  const newer = (version: string): NewerVersion => ({ kind: "release", version, url: "https://github.com/getmirador/mirador/releases/tag/nightly" });

  test("is newer when this platform's update.json names a later one", async () => {
    answer = () => Response.json({ version: "0.27.0-nightly.11" });
    asked.length = 0;

    expect(await newerNightly(RUNNING, address)).toEqual(newer("0.27.0-nightly.11"));
    expect(asked).toEqual([`/nightly/${UPDATE_FILE}`]);
  });

  test("is nothing to show when it is this one, an older one or no nightly at all", async () => {
    for (const version of [RUNNING, "0.27.0-nightly.9", "0.28.0", undefined]) {
      answer = () => Response.json({ version });
      expect(await newerNightly(RUNNING, address)).toBeNull();
    }
  });

  test("is nothing to show before this platform has one", async () => {
    answer = () => new Response("Not Found", { status: 404 });
    expect(await newerNightly(RUNNING, address)).toBeNull();
  });

  test("can't be told when GitHub fails or can't be reached", async () => {
    answer = () => new Response("unavailable", { status: 503 });
    await expect(newerNightly(RUNNING, address)).rejects.toThrow("GitHub answered 503");
    await expect(newerNightly(RUNNING, "http://127.0.0.1:9/nightly")).rejects.toThrow("Couldn't reach GitHub");
  });

  test("is what a nightly host without a checkout looks for, instead of the latest release", async () => {
    answer = () => Response.json({ version: "0.27.0-nightly.11", tag_name: "v9.0.0" });
    const latestRelease = `http://127.0.0.1:${github.port}/latest`;

    expect(await newerVersionLookup(source, latestRelease, RUNNING, address)(true)).toEqual(newer("0.27.0-nightly.11"));
    expect(await newerVersionLookup(source, latestRelease, "0.27.0", address)(true)).toMatchObject({ version: "9.0.0" });
  });

  test("is asked for at the nightly release's own address", async () => {
    const fetching = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
    try {
      expect(await newerVersionLookup(source, "http://127.0.0.1:9/unused", RUNNING)(true)).toBeNull();
      expect(fetching.mock.calls.map(([url]) => url)).toEqual([`https://github.com/getmirador/mirador/releases/download/nightly/${UPDATE_FILE}`]);
    } finally {
      fetching.mockRestore();
    }
  });
});

describe("the latest published release", () => {
  let answer: () => Response = () => new Response(null, { status: 404 });
  const github = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => answer() });
  const latestRelease = `http://127.0.0.1:${github.port}/repos/getmirador/mirador/releases/latest`;
  afterAll(() => github.stop(true));

  test("is newer when its tag is, with a link made from the tag rather than the address it sent", async () => {
    answer = () => Response.json({ tag_name: "v0.4.0", html_url: "https://elsewhere.example/" });
    expect(await newerRelease(latestRelease, "0.3.3")).toEqual({ kind: "release", version: "0.4.0", url: "https://github.com/getmirador/mirador/releases/tag/v0.4.0" });
  });

  test("is nothing to show when it is this version or a pre-release", async () => {
    answer = () => Response.json({ tag_name: "v0.3.3" });
    expect(await newerRelease(latestRelease, "0.3.3")).toBeNull();
    answer = () => Response.json({ tag_name: "v0.4.0-rc1" });
    expect(await newerRelease(latestRelease, "0.3.3")).toBeNull();
  });

  test("is nothing to show while GitHub has none to give, as for a private repository", async () => {
    answer = () => new Response("Not Found", { status: 404 });
    expect(await newerRelease(latestRelease, "0.3.3")).toBeNull();
  });

  test("can't be told when GitHub fails, such as over its rate limit", async () => {
    answer = () => new Response("rate limited", { status: 403 });
    await expect(newerRelease(latestRelease, "0.3.3")).rejects.toThrow("GitHub answered 403");
  });

  test("can't be told when GitHub can't be reached, and says so", async () => {
    await expect(newerRelease("http://127.0.0.1:9/repos/getmirador/mirador/releases/latest", "0.3.3")).rejects.toThrow("Couldn't reach GitHub");
  });
});

describe("new commits on a checkout's upstream", () => {
  const root = mkdtempSync(join(tmpdir(), "mirador-newer-commits-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const git = (directory: string, ...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: directory,
      encoding: "utf8",
    }).trim();
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  const elsewhere = join(root, "elsewhere");
  mkdirSync(checkout);
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(checkout, "init", "--quiet", "-b", "main");
  git(checkout, "commit", "--quiet", "--allow-empty", "-m", "first");
  git(checkout, "remote", "add", "origin", origin);
  git(checkout, "push", "--quiet", "-u", "origin", "main");
  git(root, "clone", "--quiet", origin, elsewhere);
  git(elsewhere, "commit", "--quiet", "--allow-empty", "-m", "second");
  git(elsewhere, "commit", "--quiet", "--allow-empty", "-m", "third");
  git(elsewhere, "push", "--quiet");

  test("are none until fetched, then counted, and none again once pulled", async () => {
    expect(await newerCommits(checkout, false)).toBeNull();
    expect(await newerCommits(checkout, true)).toEqual({ kind: "checkout", commits: 2, upstream: "origin/main", upstreamCommit: git(elsewhere, "rev-parse", "HEAD") });
    git(checkout, "merge", "--quiet", "--ff-only", "origin/main");
    expect(await newerCommits(checkout, false)).toBeNull();
  });

  test("are nothing to show on a branch that follows no upstream", async () => {
    git(checkout, "switch", "--quiet", "-c", "local-only");
    expect(await newerCommits(checkout, true)).toBeNull();
    git(checkout, "switch", "--quiet", "main");
  });

  test("can't be told with a detached HEAD, or when the remote can't be reached", async () => {
    git(checkout, "switch", "--quiet", "--detach");
    await expect(newerCommits(checkout, false)).rejects.toThrow();
    git(checkout, "switch", "--quiet", "main");
    git(checkout, "remote", "set-url", "origin", join(root, "gone.git"));
    await expect(newerCommits(checkout, true)).rejects.toThrow("Couldn't fetch origin/main");
    git(checkout, "remote", "set-url", "origin", origin);
  });

  test("are what a host with .git in its source looks for, and a release's source without it looks for a release", async () => {
    expect(await newerVersionLookup(checkout, "http://127.0.0.1:9/unused")(false)).toBeNull();
    await expect(newerVersionLookup(root, "http://127.0.0.1:9/unused")(false)).rejects.toThrow();
  });
});

describe("pulling a checkout's upstream", () => {
  const root = mkdtempSync(join(tmpdir(), "mirador-pull-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const git = (directory: string, ...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: directory,
      encoding: "utf8",
    }).trim();

  function checkoutBehindUpstream(name: string) {
    const base = join(root, name);
    const origin = join(base, "origin.git");
    const checkout = join(base, "checkout");
    const elsewhere = join(base, "elsewhere");
    mkdirSync(base, { recursive: true });
    git(base, "init", "--quiet", "--bare", "-b", "main", origin);
    mkdirSync(checkout);
    git(checkout, "init", "--quiet", "-b", "main");
    git(checkout, "config", "core.autocrlf", "false");
    writeFileSync(join(checkout, "f.txt"), "base\n");
    git(checkout, "add", "--all");
    git(checkout, "commit", "--quiet", "-m", "first");
    git(checkout, "remote", "add", "origin", origin);
    git(checkout, "push", "--quiet", "-u", "origin", "main");
    git(base, "clone", "--quiet", origin, elsewhere);
    return { checkout, elsewhere };
  }

  const pushUpstreamChange = (elsewhere: string) => {
    writeFileSync(join(elsewhere, "f.txt"), "upstream\n");
    git(elsewhere, "add", "--all");
    git(elsewhere, "commit", "--quiet", "-m", "upstream");
    git(elsewhere, "push", "--quiet");
  };

  test("fast-forwards the checkout to its upstream, and says nothing when it did", async () => {
    const { checkout, elsewhere } = checkoutBehindUpstream("ff");
    pushUpstreamChange(elsewhere);
    git(checkout, "fetch", "--quiet");

    expect(await pullCheckout(checkout)).toBeNull();
    expect(git(checkout, "rev-parse", "HEAD")).toBe(git(elsewhere, "rev-parse", "HEAD"));
    expect(readFileSync(join(checkout, "f.txt"), "utf8")).toBe("upstream\n");
    expect(await newerCommits(checkout, false)).toBeNull();
  });

  test("leaves uncommitted work as it is, and says why it can't pull over it", async () => {
    const { checkout, elsewhere } = checkoutBehindUpstream("dirty");
    pushUpstreamChange(elsewhere);
    git(checkout, "fetch", "--quiet");
    writeFileSync(join(checkout, "f.txt"), "local work\n");

    expect(await pullCheckout(checkout)).toContain("Your local changes");
    expect(readFileSync(join(checkout, "f.txt"), "utf8")).toBe("local work\n");
  });

  test("won't rewrite a checkout that has its own commits, and says why", async () => {
    const { checkout, elsewhere } = checkoutBehindUpstream("diverged");
    pushUpstreamChange(elsewhere);
    git(checkout, "fetch", "--quiet");
    writeFileSync(join(checkout, "own.txt"), "own\n");
    git(checkout, "add", "--all");
    git(checkout, "commit", "--quiet", "-m", "own");

    expect(await pullCheckout(checkout)).toContain("fast-forward");
    expect(readFileSync(join(checkout, "own.txt"), "utf8")).toBe("own\n");
  });

  test("says why when git can't even start, rather than leave the pull unanswered", async () => {
    const { checkout } = checkoutBehindUpstream("no-git");
    const path = process.env.PATH;
    // An empty PATH would not do: Bun then looks in a default one.
    process.env.PATH = join(root, "no-such-folder");
    try {
      expect(await pullCheckout(checkout)).toContain("not found");
    } finally {
      process.env.PATH = path;
    }
  });
});

describe("watching for a newer version", () => {
  const release = (version: string): NewerVersion => ({ kind: "release", version, url: `https://github.com/getmirador/mirador/releases/tag/v${version}` });

  function watcherAnswering(...answers: (NewerVersion | null | Error)[]) {
    const announced: (NewerVersion | null)[] = [];
    const fetched: boolean[] = [];
    const watcher = new NewerVersionWatcher(
      async (fetching) => {
        fetched.push(fetching);
        const answer = answers.shift() ?? null;
        if (answer instanceof Error) throw answer;
        return answer;
      },
      (newer) => announced.push(newer),
    );
    return { watcher, announced, fetched };
  }

  test("announces only what changed, and keeps the last answer when it can't tell", async () => {
    const { watcher, announced } = watcherAnswering(release("0.4.0"), release("0.4.0"), new Error("offline"), null);
    for (let look = 0; look < 4; look++) await watcher.look(true);
    expect(announced).toEqual([release("0.4.0"), null]);
    expect(watcher.current).toBeNull();
  });

  test("recounts without fetching once started, and not at all on a host that doesn't look", async () => {
    const { watcher, fetched } = watcherAnswering(null, null);
    watcher.recount();
    await watcher.look(true);
    expect(fetched).toEqual([true]);
    watcher.start();
    watcher.recount();
    watcher.stop();
    await watcher.look(true);
    expect(fetched).toEqual([true, true, false, true]);
  });

  test("a look asked for now says why it failed, keeping the last answer, and says nothing when it didn't", async () => {
    const { watcher, fetched } = watcherAnswering(release("0.4.0"), new Error("Couldn't reach GitHub"), null);
    expect(await watcher.lookNow()).toBeNull();
    expect(await watcher.lookNow()).toEqual({ problem: "Couldn't reach GitHub" });
    expect(watcher.current).toEqual(release("0.4.0"));
    expect(await watcher.lookNow()).toBeNull();
    expect(watcher.current).toBeNull();
    expect(fetched).toEqual([true, true, true]);
  });

  test("looks one at a time, so a slow fetch can't undo the recount after it", async () => {
    let finishTheFetch = () => {};
    const slowFetch = new Promise<NewerVersion | null>((resolve) => (finishTheFetch = () => resolve(release("0.4.0"))));
    const watcher = new NewerVersionWatcher((fetching) => (fetching ? slowFetch : Promise.resolve(null)), () => {});
    const looks = [watcher.look(true), watcher.look(false)];
    await Bun.sleep(5);
    finishTheFetch();
    await Promise.all(looks);
    expect(watcher.current).toBeNull();
  });
});

describe("CheckoutPull", () => {
  test("shares one in-flight pull across concurrent callers, runs pulled while still running, and clears running when settled", async () => {
    const finish = Promise.withResolvers<string | null>();
    let runs = 0;
    const runningDuringPulled: boolean[] = [];
    const checkoutPull = new CheckoutPull(
      () => {
        runs++;
        return finish.promise;
      },
      () => {
        runningDuringPulled.push(checkoutPull.running);
      },
    );

    expect(checkoutPull.running).toBe(false);
    const first = checkoutPull.pull();
    const second = checkoutPull.pull();
    expect(second).toBe(first);
    expect(runs).toBe(1);
    expect(checkoutPull.running).toBe(true);

    finish.resolve(null);
    expect(await Promise.all([first, second])).toEqual([null, null]);
    expect(runningDuringPulled).toEqual([true]);
    expect(checkoutPull.running).toBe(false);
  });

  test("does not call pulled on a failure string, clears running, and lets a later pull try again", async () => {
    const results: (string | null)[] = ["not a fast-forward", null];
    let runs = 0;
    let pulled = 0;
    const checkoutPull = new CheckoutPull(
      async () => {
        runs++;
        return results.shift() ?? null;
      },
      () => void pulled++,
    );

    expect(await checkoutPull.pull()).toBe("not a fast-forward");
    expect(pulled).toBe(0);
    expect(checkoutPull.running).toBe(false);

    expect(await checkoutPull.pull()).toBeNull();
    expect(runs).toBe(2);
    expect(pulled).toBe(1);
    expect(checkoutPull.running).toBe(false);
  });

  test("does not call pulled on a rejection or synchronous throw, and clears running so a later pull runs again", async () => {
    let attempt = 0;
    let pulled = 0;
    const checkoutPull = new CheckoutPull(
      () => {
        attempt++;
        if (attempt === 1) throw new Error("sync boom");
        if (attempt === 2) return Promise.reject(new Error("async boom"));
        return Promise.resolve(null);
      },
      () => void pulled++,
    );

    await expect(checkoutPull.pull()).rejects.toThrow("sync boom");
    expect(pulled).toBe(0);
    expect(checkoutPull.running).toBe(false);

    await expect(checkoutPull.pull()).rejects.toThrow("async boom");
    expect(pulled).toBe(0);
    expect(checkoutPull.running).toBe(false);

    expect(await checkoutPull.pull()).toBeNull();
    expect(attempt).toBe(3);
    expect(pulled).toBe(1);
    expect(checkoutPull.running).toBe(false);
  });

  test("keeps an already-armed idle restart waiting while running, and skips page rebuilds during the pull and after hostCodeEdited", async () => {
    const finishPull = Promise.withResolvers<string | null>();
    const restarted = Promise.withResolvers<void>();
    const dir = mkdtempSync(join(tmpdir(), "mirador-pull-restart-"));
    let looks = 0;
    const conversations = { prepareForRestart: async () => [] } as unknown as ConversationService;
    const hub = { broadcast: () => {} } as unknown as Hub;
    const restart = new HostRestart(
      hub,
      conversations,
      dir,
      async () => {},
      () => restarted.resolve(),
      () => {
        looks++;
        return checkoutPull.running ? ["newer-version-pull"] : [];
      },
      10,
    );
    const checkoutPull = new CheckoutPull(
      () => finishPull.promise,
      () => restart.hostCodeEdited(),
    );
    let rebuilt = 0;
    let checkedOlderCode = 0;
    const pageRebuilds = new PageRebuilds(
      {
        rebuild: () => void rebuilt++,
        hostRunsOlderCode: () => {
          checkedOlderCode++;
          return restart.codeChanged || checkoutPull.running;
        },
      },
      10,
    );

    try {
      const pullPromise = checkoutPull.pull();
      restart.restartOnceIdle();
      pageRebuilds.edited("web/App.tsx");
      while (looks < 4 || checkedOlderCode < 1) await Bun.sleep(10);

      expect(restart.waitsFor).toEqual(["newer-version-pull"]);
      expect(rebuilt).toBe(0);

      finishPull.resolve(null);
      expect(await pullPromise).toBeNull();
      expect(restart.codeChanged).toBe(true);

      pageRebuilds.edited("web/Changes.tsx");
      while (checkedOlderCode < 2) await Bun.sleep(10);
      expect(rebuilt).toBe(0);

      await restarted.promise;
    } finally {
      restart.callOffRestartOnceIdle();
      pageRebuilds.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
