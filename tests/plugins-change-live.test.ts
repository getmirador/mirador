import { describe, expect, test } from "bun:test";
import type { ServerMessage } from "../shared/protocol.ts";
import { connection } from "../web/connection.ts";
import { pathCommands, pluginCommands } from "../web/plugin-commands.tsx";
import { conversationPlugins, looksOfPlugins, titlesOfPlugins, toolTitlesOfPlugins } from "../web/plugin-settings.ts";
import { initialStateFor, reducer, type AppState } from "../web/state.ts";
import { snapshotMessage } from "./snapshot-message.ts";

type PluginViews = Extract<ServerMessage, { type: "plugins.views" }>;

const serverSent = (state: AppState, message: ServerMessage) => reducer(state, { type: "server", message });

const tabState = { seq: 1, shown: true, state: {}, problem: null };

function pageShowingBoth(): AppState {
  const loaded = serverSent(
    initialStateFor(null, null, null, false),
    snapshotMessage({
      pluginWindows: { board: "Board", wave: "Wave" },
      workspaceTabs: { board: "Board", wave: "Wave" },
      roomTabs: { board: "Board", wave: "Wave" },
    }),
  );
  const withTabs = [
    { type: "plugin-tab.state", workspaceId: "w1", plugin: "board", ...tabState },
    { type: "plugin-tab.state", workspaceId: "w1", plugin: "wave", ...tabState },
    { type: "room-tab.state", roomId: "r1", plugin: "wave", ...tabState },
  ].reduce((state, message) => serverSent(state, message as ServerMessage), loaded);
  return { ...withTabs, conversationPluginTabs: { c1: { board: tabState, wave: tabState } } };
}

const waveGone: PluginViews = {
  type: "plugins.views",
  installedApps: [],
  canvasViews: {},
  pluginWindows: { board: "Board" },
  workspaceTabs: { board: "Board" },
  roomTabs: { board: "Board" },
};

const fromAnOlderHost: PluginViews = { type: "plugins.views", installedApps: [], canvasViews: {} };

describe("the page when plugins change while Mirador runs", () => {
  test("keeps nothing of a plugin that went: its window selected, its tabs' states, its titles", () => {
    const before = { ...pageShowingBoth(), selectedToolPlugin: "wave" };
    const after = serverSent(before, waveGone);

    expect(after.selectedToolPlugin).toBeNull();
    expect([after.pluginWindows, after.workspaceTabs, after.roomTabs]).toEqual([{ board: "Board" }, { board: "Board" }, { board: "Board" }]);
    expect(Object.keys(after.pluginTabs.w1!)).toEqual(["board"]);
    expect(after.conversationPluginTabs).toEqual({ c1: { board: tabState } });
    expect(Object.keys(after.roomPluginTabs.r1!)).toEqual([]);
  });

  test("keeps the selected window of a plugin that stays", () => {
    expect(serverSent({ ...pageShowingBoth(), selectedToolPlugin: "board" }, waveGone).selectedToolPlugin).toBe("board");
  });

  test("keeps what an older host's message doesn't say", () => {
    const before = { ...pageShowingBoth(), selectedToolPlugin: "wave" };
    const after = serverSent(before, fromAnOlderHost);

    expect(after.selectedToolPlugin).toBe("wave");
    expect([after.pluginWindows, after.workspaceTabs, after.roomTabs]).toEqual([before.pluginWindows, before.workspaceTabs, before.roomTabs]);
    expect([after.pluginTabs, after.conversationPluginTabs, after.roomPluginTabs]).toEqual([before.pluginTabs, before.conversationPluginTabs, before.roomPluginTabs]);
  });

  test("lists the plugins and their commands as the last message said, keeping what it leaves out", () => {
    connection.dispatchMessage({
      ...fromAnOlderHost,
      installedApps: [{ name: "counter", title: "Counter", viewPath: "/apps/counter/view.js" }],
      pluginToolTitles: { "board:pin": "Board" },
      pluginTitles: { board: "Board" },
      conversationPlugins: [{ plugin: "board", title: "Board", tools: ["board:pin"], scope: "workspace" }],
      pluginLooks: { board: { icon: null, tagline: "Pins" } },
      pluginCommands: [{ plugin: "board", name: "board:pin", description: "Pin", hint: null }],
    });
    const listed = () => [toolTitlesOfPlugins(), titlesOfPlugins(), conversationPlugins(), looksOfPlugins(), pluginCommands().map(({ name }) => name), pathCommands()];
    const said = listed();
    expect(said.slice(0, 2)).toEqual([{ "board:pin": "Board" }, { board: "Board" }]);
    expect(said.slice(4)).toEqual([["counter:open", "board:pin"], ["counter:open"]]);

    connection.dispatchMessage({ ...fromAnOlderHost, installedApps: [{ name: "counter", title: "Counter", viewPath: "/apps/counter/view.js" }] });
    expect(listed()).toEqual(said);

    connection.dispatchMessage({ ...fromAnOlderHost, pluginToolTitles: {}, pluginTitles: {}, conversationPlugins: [], pluginLooks: {}, pluginCommands: [] });
    expect(listed()).toEqual([{}, {}, [], {}, [], []]);
  });
});
