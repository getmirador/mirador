import { effectivePluginsChosenOnly, switchOf } from "../../shared/apps.ts";
import type { ServerMessage } from "../../shared/protocol.ts";
import type { CanvasPlugins } from "../canvas/plugins.ts";
import type { Hub } from "../hub.ts";
import type { PluginSettingsStore } from "../plugin-settings.ts";
import type { Store } from "../store.ts";
import type { AppDocuments } from "./documents.ts";
import type { RunningPlugins } from "./running-plugins.ts";

export interface PluginAudience {
  store: Store;
  hub: Hub;
  running: RunningPlugins;
  canvasPlugins: CanvasPlugins;
  apps: AppDocuments;
  pluginSettings: PluginSettingsStore;
  shownProfileSettingsChanged(): void;
  agentToolsChanged(): void;
}

type Served = Pick<PluginAudience, "apps" | "canvasPlugins" | "running">;

/** Where the plugins' views are served, with what else the pages show of the plugins running. */
export const pluginViewsMessage = ({ apps, canvasPlugins, running }: Served): ServerMessage => ({
  type: "plugins.views",
  installedApps: apps.installed(),
  canvasViews: canvasPlugins.viewPaths(),
  pluginToolTitles: canvasPlugins.toolTitles(),
  pluginTitles: canvasPlugins.pluginTitles(),
  pluginLooks: running.looks,
  pluginCommands: canvasPlugins.commands(),
  conversationPlugins: canvasPlugins.conversationPlugins(),
  pluginWindows: canvasPlugins.windowTitles(),
  workspaceTabs: canvasPlugins.workspaceTabTitles(),
  roomTabs: canvasPlugins.roomTabTitles(),
});

/** What of the plugins goes into agents' tool lists: a new list costs each agent its prompt cache, so it is sent only when this changes. */
const toolListsOf = ({ running: { canvases, apps }, canvasPlugins, store }: Pick<PluginAudience, "running" | "canvasPlugins" | "store">) =>
  JSON.stringify([
    canvases.map((plugin) => {
      const { manifest, host } = plugin;
      return [
        manifest.name,
        canvasPlugins.scopeOf(plugin),
        switchOf(manifest.profileSettings)?.default,
        manifest.defaultWorkspaces,
        manifest.guide !== undefined,
        host.guidance?.summary,
        Object.entries(host.tools).map(([name, { description, input, onDemand }]) => [name, description, input, onDemand]),
      ];
    }),
    store.listProfiles().map((profile) => canvasPlugins.directToolsForProfile(profile)),
    apps.map(({ manifest }) => [manifest.name, manifest.title, manifest.scope, manifest.defaultWorkspaces, manifest.guide !== undefined]),
  ]);

/** Tells the pages and the agents what the plugins running now offer, after one of them started, changed or went. */
export function pluginAnnouncer(audience: PluginAudience) {
  const { store, hub, running, canvasPlugins, apps, pluginSettings } = audience;
  const shownSettings = () => JSON.stringify(pluginSettings.shownProfileSettings());
  let told = { toolLists: toolListsOf(audience), shownSettings: shownSettings() };
  return (pluginName: string) => {
    const now = { toolLists: toolListsOf(audience), shownSettings: shownSettings() };
    hub.broadcast(pluginViewsMessage(audience));
    hub.broadcast({ type: "plugins.settings", pluginSettings: pluginSettings.all() });
    hub.broadcast({
      type: "plugins.workspace-defaults",
      pluginsChosenOnly: effectivePluginsChosenOnly(store.pluginWorkspaceDefaults(), { ...apps.manifestWorkspaceDefaults(), ...canvasPlugins.manifestWorkspaceDefaults() }),
    });
    hub.broadcast({ type: "plugins.revoked-running", plugins: running.revoked() });
    if (now.shownSettings !== told.shownSettings) audience.shownProfileSettingsChanged();
    canvasPlugins.republish(pluginName);
    if (now.toolLists !== told.toolLists) audience.agentToolsChanged();
    told = now;
  };
}
