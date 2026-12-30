import { AutostartEntry, autostartEntryPath } from "./autostart.ts";
import { BackgroundHostAgent, type BackgroundHost } from "./background-host.ts";
import { runCommand } from "./commands.ts";
import { hostAgentLabel, launchAgentPath, openAtLoginLabel } from "./launch-agents.ts";
import { LaunchAgent } from "./launchd.ts";
import { MainAppLoginItem, OpenAtLogin, type LoginItem } from "./open-at-login.ts";
import { systemProcesses } from "./processes.ts";
import { RunKeyEntry } from "./run-key.ts";
import { mainAppService, type MainAppService } from "./service-management.ts";
import { HostScheduledTask, type HostTaskFiles } from "./scheduled-task.ts";
import { hostServiceName, HostUserService, userUnitPath } from "./systemd.ts";
import { interruptConsoleOf } from "./windows-console.ts";
import { parentOf } from "./windows-processes.ts";

export interface PlatformContext {
  platform: NodeJS.Platform;
  appName: string;
  port: number;
  home: string;
  configHome: string;
  appPath: string | null;
  shell: string;
  overrides: Record<string, string>;
  hostLog: string;
  hostTaskFiles: HostTaskFiles;
  mainApp?: () => MainAppService | null;
}

export interface PlatformServices {
  openAtLogin: LoginItem;
  background: BackgroundHost;
}

/**
 * On macOS the app as its own login item (a LaunchAgent for a copy on another port or data folder) and a LaunchAgent
 * for the host; on Linux a systemd user service for the host and an XDG autostart entry for the app; on Windows a
 * scheduled task for the host and a Run key value for the app.
 */
export function platformServices(context: PlatformContext): PlatformServices {
  const { platform, appName, port, home, configHome, appPath, shell, overrides, hostLog, hostTaskFiles, mainApp = mainAppService } = context;
  const backgroundEnvironment = { shell, overrides, logPath: hostLog };
  if (platform === "linux") {
    return {
      openAtLogin: new AutostartEntry(autostartEntryPath(configHome, port), { appName, overrides }, appPath),
      background: new HostUserService(port, userUnitPath(configHome, hostServiceName(port)), backgroundEnvironment),
    };
  }
  if (platform === "win32") {
    const ports = { run: runCommand, processes: systemProcesses, parentOf, interrupt: interruptConsoleOf, pause: Bun.sleep };
    return {
      openAtLogin: new RunKeyEntry(port, appPath, overrides),
      background: new HostScheduledTask(port, hostTaskFiles, backgroundEnvironment, ports),
    };
  }
  if (platform === "darwin") {
    const agentAt = (label: string) => new LaunchAgent(label, launchAgentPath(home, label), process.getuid!());
    return {
      openAtLogin: macOpenAtLogin(agentAt(openAtLoginLabel(port)), appPath, overrides, mainApp),
      background: new BackgroundHostAgent(agentAt(hostAgentLabel(port)), backgroundEnvironment),
    };
  }
  throw new Error(`The desktop app runs on macOS, Linux and Windows, not on ${platform}.`);
}

/** A copy on another port or data folder needs those handed to it as it opens, which only the LaunchAgent can do. */
function macOpenAtLogin(agent: LaunchAgent, appPath: string | null, overrides: Record<string, string>, mainApp: () => MainAppService | null): LoginItem {
  const opensWithoutOverrides = appPath !== null && Object.keys(overrides).length === 0;
  const service = opensWithoutOverrides ? mainApp() : null;
  return service ? new MainAppLoginItem(service, agent) : new OpenAtLogin(agent, appPath, overrides);
}
