import { describe, expect, test } from "bun:test";
import type { InstalledPlugins } from "../host/apps/installed-plugins.ts";
import { officialPluginInstaller, type PluginCatalog } from "../host/plugin-catalog.ts";
import { offerRuns, startsOnceInstalled, type PluginOffer } from "../shared/apps.ts";

const APP_ONLY: PluginOffer["hostCode"] = [{ part: "app", file: "host.ts" }];

const offer = (more: Partial<PluginOffer>): PluginOffer => ({
  id: "o1",
  name: "counter",
  title: "Counter",
  version: "1.0.0",
  remote: "https://example.com/counter.git",
  branch: "main",
  release: null,
  commit: "c".repeat(40),
  subject: "Count",
  build: null,
  hostCode: [{ part: "canvas", file: "host.ts" }],
  replaces: null,
  ...more,
});

test.each([
  ["the host says needn't wait", { waitsForRestart: false }, true],
  ["the host says waits", { waitsForRestart: true }, false],
  ["an older host made, with canvas tools", {}, false],
  ["an older host made, of a new app alone", { hostCode: APP_ONLY }, true],
  ["an older host made, of an app's update", { hostCode: APP_ONLY, replaces: { folder: "counter", commits: [] } }, false],
])("an offer %s is said to run when it does", (_, more, atOnce) => {
  expect(startsOnceInstalled(offer(more))).toBe(atOnce);
  expect(offerRuns(offer(more)).at(-1)).toEndWith(atOnce ? "once it is installed." : "from its next start.");
});

describe("what the agent that asked for a plugin hears once it is installed", () => {
  function installing({ waits = false, problem = null as string | null } = {}) {
    const plugins = {
      folder: "plugins",
      restartNeeded: waits,
      install: async () => ({ name: "counter", title: "Counter" }),
      list: async () => [{ folder: "counter", problem }],
      waitsForRestart: () => waits,
    } as unknown as InstalledPlugins;
    const handoff = (pluginName: string, conversationId: string) => `The tools of ${pluginName} for ${conversationId}.`;
    return officialPluginInstaller({ shown: () => [] } as unknown as PluginCatalog, plugins, () => {}, handoff).settle("o1", true, "c1");
  }

  test("that it works now, with what it brings", async () => {
    expect(await installing()).toBe("Mirador installed the Counter plugin, which works now, without a restart. Search your tools for what follows if it isn't among them.\n\nThe tools of counter for c1.");
  });

  test("that it waits for a restart", async () => {
    expect(await installing({ waits: true })).toContain("uses it from its next restart");
  });

  test("that it didn't load, and why", async () => {
    expect(await installing({ waits: true, problem: "words broke" })).toBe("Mirador installed the Counter plugin, but it didn't load: words broke. Tell the user.");
  });
});
