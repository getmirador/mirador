const HOOK_LIMIT_MS = 10_000;

/**
 * Runs the plugins' hooks of one settings export or import, each within a time limit. A plugin's hook that ran out of it
 * isn't run again, so one that hangs holds the run up once rather than once for each workspace. Its other hooks still
 * run: a workspace it planned comes in even when planning another one hung.
 */
export class PluginHooks {
  private readonly timeouts = new Map<string, Error>();

  constructor(private readonly limitMs = HOOK_LIMIT_MS) {}

  async run<T>(plugin: string, what: string, hook: () => T | Promise<T>): Promise<T> {
    const hookOfPlugin = `${plugin}: ${what}`;
    const earlierTimeout = this.timeouts.get(hookOfPlugin);
    if (earlierTimeout) throw earlierTimeout;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outOfTime = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const timeout = new Error(`${what} timed out after ${Math.round(this.limitMs / 1000)}s.`);
        this.timeouts.set(hookOfPlugin, timeout);
        reject(timeout);
      }, this.limitMs);
    });
    try {
      return await Promise.race([hook(), outOfTime]);
    } finally {
      clearTimeout(timer);
    }
  }
}
