import { resolve } from "node:path";
import type { PluginLook, PluginWait } from "../../shared/apps.ts";
import type { CanvasPlugins } from "../canvas/plugins.ts";
import { revokedWhileRunning } from "../plugin-catalog.ts";
import type { AppDocuments, ClosedApp } from "./documents.ts";
import { NeedsRestart } from "./fresh-import.ts";
import { commitsOf, pluginLooksOf, type Revocations, type RunningSet } from "./installed-plugins.ts";
import { loadPluginLive, loadPlugins, loadProblemOf, pluginFolders, type AppPlugin, type CanvasPlugin, type PluginLoadProblem, type PluginParts, type ViewWatching } from "./plugins.ts";

const NOTHING: PluginParts = { app: null, canvas: null };
const NOTHING_OPEN: ClosedApp = { reopen: async () => {}, forget: () => {} };

const nameOf = ({ app, canvas }: PluginParts) => (app ?? canvas)?.manifest.name ?? null;

/**
 * The plugins running now. Its arrays are the ones the canvas tools, the app documents and the Plugins settings read, and
 * they change as plugins start, are replaced and stop while Mirador runs, one change at a time.
 */
export class RunningPlugins implements RunningSet {
  readonly apps: AppPlugin[] = [];
  readonly canvases: CanvasPlugin[] = [];
  readonly problems: PluginLoadProblem[] = [];
  readonly looks: Record<string, PluginLook> = {};
  private readonly commits = new Map<string, string>();
  private revocations: Revocations = { revocationOf: () => null };
  private hosts: { canvasPlugins: CanvasPlugins; documents: AppDocuments } | null = null;
  private views: ViewWatching | null = null;
  private tell: (pluginName: string) => void = () => {};

  constructor(private readonly folder: string) {}

  /** As Mirador starts, before anything holds the plugins. */
  async loadAtStart(revocations: Revocations) {
    this.revocations = revocations;
    (await commitsOf(pluginFolders(this.folder))).forEach((commit, folder) => this.commits.set(folder, commit));
    const loaded = await loadPlugins(this.folder, (folder) => revocations.revocationOf(this.commits.get(folder) ?? null));
    this.apps.push(...loaded.apps);
    this.canvases.push(...loaded.canvases);
    this.problems.push(...loaded.problems);
    Object.assign(this.looks, await pluginLooksOf(this.parts()));
  }

  /** What holds the plugins, which a change of them goes through. */
  runsWith(canvasPlugins: CanvasPlugins, documents: AppDocuments) {
    this.hosts = { canvasPlugins, documents };
  }

  followsViewsWith(views: ViewWatching) {
    this.views = views;
  }

  tells(changed: (pluginName: string) => void) {
    this.tell = changed;
  }

  isLoaded(name: string) {
    return this.parts().some(({ manifest }) => manifest.name === name);
  }

  manifests() {
    return this.parts().map(({ manifest }) => manifest);
  }

  /** Those whose running release the catalog has revoked since they loaded. */
  revoked() {
    return revokedWhileRunning(this.parts(), this.commits, this.revocations);
  }

  runsFrom(folder: string) {
    return nameOf(this.partsIn(folder)) !== null;
  }

  waitsToReplace(folder: string) {
    const { canvas } = this.partsIn(folder);
    return canvas !== null && this.hosts !== null && this.hosts.canvasPlugins.stopsOnlyAtRestart(canvas);
  }

  async start(folder: string): Promise<PluginWait | null> {
    if (this.waitsToReplace(folder)) return this.waiting(folder, "background");
    const running = this.partsIn(folder);
    const commit = (await commitsOf([folder])).get(folder);
    const loaded = await this.loadedFrom(folder, nameOf(running), commit);
    return loaded === null ? this.waiting(folder, "dependencies") : this.change(folder, running, loaded, commit);
  }

  async stop(folder: string): Promise<PluginWait | null> {
    if (this.waitsToReplace(folder)) return "background";
    const running = this.partsIn(folder);
    if (nameOf(running) !== null) return this.change(folder, running, NOTHING, undefined);
    this.forgetProblem(folder);
    return null;
  }

  private parts() {
    return [...this.canvases, ...this.apps];
  }

  private partsIn(folder: string): PluginParts {
    const inFolder = (plugin: AppPlugin | CanvasPlugin) => resolve(plugin.folder) === resolve(folder);
    return { app: this.apps.find(inFolder) ?? null, canvas: this.canvases.find(inFolder) ?? null };
  }

  /** The folder's plugin as it is on disk; null when only a new process would load it, and throws, noting why, when nothing would. */
  private async loadedFrom(folder: string, runningName: string | null, commit: string | undefined): Promise<PluginParts | null> {
    const elsewhere = (plugin: AppPlugin | CanvasPlugin) => resolve(plugin.folder) !== resolve(folder);
    try {
      return await loadPluginLive(folder, {
        others: { apps: this.apps.filter(elsewhere), canvases: this.canvases.filter(elsewhere) },
        revokedBecause: this.revocations.revocationOf(commit ?? null),
        runningName,
      });
    } catch (error) {
      if (error instanceof NeedsRestart) {
        console.warn(`The plugin in ${folder} loads at the next start: ${error.message}`);
        return null;
      }
      this.forgetProblem(folder);
      this.problems.push(loadProblemOf(folder, error));
      throw error;
    }
  }

  private async change(folder: string, before: PluginParts, after: PluginParts, commit: string | undefined): Promise<PluginWait | null> {
    const name = (nameOf(before) ?? nameOf(after))!;
    const looks = await pluginLooksOf([after.canvas ?? after.app].filter((part) => part !== null));
    const closed = before.app || after.app ? await this.hosts!.documents.closeApp(name) : NOTHING_OPEN;
    if (closed === null) return this.waiting(folder, "task");
    try {
      this.swap(folder, before, after);
      delete this.looks[name];
      Object.assign(this.looks, looks);
      if (commit === undefined) this.commits.delete(folder);
      else this.commits.set(folder, commit);
      this.forgetProblem(folder);
    } finally {
      if (after.app) await closed.reopen();
      else closed.forget();
    }
    this.tell(name);
    return null;
  }

  /** Without a pause in it, so that nothing sees the plugin half changed. */
  private swap(folder: string, before: PluginParts, after: PluginParts) {
    const { canvasPlugins } = this.hosts!;
    if (before.canvas) canvasPlugins.stopBackgroundOf(before.canvas);
    const app = putInPlace(this.apps, before.app, after.app);
    const canvas = putInPlace(this.canvases, before.canvas, after.canvas);
    this.views?.follow(folder, { app, canvas });
    if (before.canvas && !canvas) canvasPlugins.forget(before.canvas);
    if (canvas) canvasPlugins.cameToRun(canvas);
  }

  private waiting(folder: string, reason: PluginWait) {
    this.forgetProblem(folder);
    return reason;
  }

  private forgetProblem(folder: string) {
    const at = this.problems.findIndex((problem) => resolve(problem.folder) === resolve(folder));
    if (at !== -1) this.problems.splice(at, 1);
  }
}

/**
 * The running object goes on as the new one, so that whatever holds it, a timer of the old code or an open document,
 * works with the new code. The plugins stay in the order of their folders, the one a start loads them in.
 */
function putInPlace<Part extends AppPlugin | CanvasPlugin>(running: Part[], before: Part | null, after: Part | null): Part | null {
  if (before && after) return Object.assign(before, after);
  if (before) running.splice(running.indexOf(before), 1);
  if (after) {
    const next = running.findIndex((plugin) => plugin.folder > after.folder);
    running.splice(next === -1 ? running.length : next, 0, after);
  }
  return after;
}
