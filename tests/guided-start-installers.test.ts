import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../host/config.ts";
import { installerCommand, officialInstaller } from "../host/guided-start/installers.ts";
import { harnessOfAccount, type StarterHarness } from "../shared/guided-start.ts";

const scratch = mkdtempSync(join(tmpdir(), "guided-start-installers-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const installerUrls: Record<StarterHarness, { unix: string; shell: string }> = {
  codex: { unix: "https://chatgpt.com/codex/install.sh", shell: "sh" },
  claude: { unix: "https://claude.ai/install.sh", shell: "bash" },
  antigravity: { unix: "https://antigravity.google/cli/install.sh", shell: "bash" },
  copilot: { unix: "https://gh.io/copilot-install", shell: "bash" },
  opencode: { unix: "https://opencode.ai/install", shell: "bash" },
};

test.each(["darwin", "linux"] as const)("on %s each official script is downloaded to a file and then run", (platform) => {
  for (const harness of Object.values(harnessOfAccount)) {
    const { command } = officialInstaller(harness, platform, { PATH: "/usr/bin" });
    const [shell, flag, script, , url, interpreter] = command;

    expect([shell, flag]).toEqual(["/bin/sh", "-c"]);
    expect([url, interpreter]).toEqual([installerUrls[harness].unix, installerUrls[harness].shell]);
    expect(script).toContain('curl -fsSL "$1" -o "$scratch/install"');
    expect(script).not.toContain("|");
  }
});

test.skipIf(process.platform === "win32")("a download that fails fails the installer, though the shell would take an empty script", async () => {
  const [shell, flag, script, name] = officialInstaller("codex", "linux", {}).command;
  const run = Bun.spawn([shell!, flag!, script!, name!, "http://127.0.0.1:1/install.sh", "sh"], { stdout: "ignore", stderr: "ignore" });

  expect(await run.exited).not.toBe(0);
});

test("only Codex is told not to ask anything", () => {
  expect(officialInstaller("codex", "darwin", {}).env).toEqual({ CODEX_NON_INTERACTIVE: "1" });
  expect(officialInstaller("claude", "darwin", {}).env).toEqual({});
});

const windows = (harness: StarterHarness) =>
  officialInstaller(harness, "win32", { SystemRoot: "D:\\Windows", PSModulePath: "C:\\Program Files\\PowerShell\\7\\Modules", PATH: "C:\\bin" });

test("on Windows every installer runs in Windows PowerShell 5.1 by its full path, without PowerShell 7's modules", () => {
  for (const harness of Object.values(harnessOfAccount)) {
    const { command, env } = windows(harness);

    expect(command.slice(0, -1)).toEqual([
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
    ]);
    expect(command.at(-1)).toStartWith("$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'\n");
    expect(command.at(-1)).not.toContain('"');
    expect(env.PATH).toBe("C:\\bin");
    expect(Object.keys(env).map((name) => name.toUpperCase())).not.toContain("PSMODULEPATH");
  }
});

test("on Windows each vendor's own way installs its program", () => {
  const script = (harness: StarterHarness) => windows(harness).command.at(-1)!;

  expect(script("codex")).toContain("irm https://chatgpt.com/codex/install.ps1 | iex");
  expect(script("claude")).toContain("irm https://claude.ai/install.ps1 | iex");
  expect(script("antigravity")).toContain("irm https://antigravity.google/cli/install.ps1 | iex");
  expect(script("copilot")).toContain(
    "winget install --id GitHub.Copilot --exact --source winget --silent --accept-package-agreements --accept-source-agreements --disable-interactivity",
  );
  expect(script("opencode")).toContain("https://api.github.com/repos/anomalyco/opencode/releases/latest");
  expect(script("opencode")).toContain("opencode-windows-arm64.zip");
  expect(script("opencode")).toContain("opencode-windows-x64.zip");
  expect(script("opencode")).toContain("Get-FileHash -Algorithm SHA256");
  expect(script("opencode")).toContain(".opencode\\bin");
  expect(windows("codex").env.CODEX_NON_INTERACTIVE).toBe("1");
});

test("a test's installer runs in place of the official one, and off refuses to install", () => {
  expect(installerCommand("codex", "/tmp/fake-installer", "darwin", { PATH: "/usr/bin" })).toEqual({ command: ["/tmp/fake-installer"], env: { PATH: "/usr/bin" } });
  expect(installerCommand("codex", "off", "darwin", {})).toBeNull();
  expect(installerCommand("codex", undefined, "darwin", {})).toEqual(officialInstaller("codex", "darwin", {}));
});

test("the environment names each agent's installer or turns installing off", () => {
  const configWith = (environment: NodeJS.ProcessEnv) => loadConfig({ MIRADOR_DATA_DIR: scratch, ...environment });

  expect(configWith({}).agentInstallers).toEqual({});
  expect(configWith({ MIRADOR_AGENT_INSTALLERS: "off", MIRADOR_COPILOT_INSTALLER: "/tmp/copilot-installer" }).agentInstallers).toEqual({
    codex: "off",
    claude: "off",
    antigravity: "off",
    copilot: "/tmp/copilot-installer",
    opencode: "off",
  });
});
