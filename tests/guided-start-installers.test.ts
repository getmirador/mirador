import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../host/config.ts";
import { installerCommand, officialInstaller } from "../host/guided-start/installers.ts";
import { downloadPercent, logTail, withMoreOutput } from "../host/guided-start/output.ts";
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

const PIECE = Buffer.alloc(512 * 1024, "mirador ");
const PIECES = 8;

const FILE_HEADERS = { "content-length": String(PIECE.length * PIECES) };

async function sendSlowly(response: ServerResponse) {
  response.writeHead(200, FILE_HEADERS);
  for (let piece = 0; piece < PIECES; piece++) {
    await Bun.sleep(150);
    response.write(PIECE);
  }
  response.end();
}

/** By node:http, as Bun.serve sends a slow stream in chunks without the Content-Length a percentage needs. */
async function vendorServer(installScript: string) {
  const server = createServer((request, response) => {
    if (request.url === "/install.sh") return void response.end(installScript);
    if (request.url === "/file" && request.method === "HEAD") return void response.writeHead(200, FILE_HEADERS).end();
    if (request.url === "/file") return void sendSlowly(response);
    if (request.url === "/listing") return void response.end("release-1.2.3");
    response.writeHead(404).end();
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

test.skipIf(process.platform === "win32")("a vendor's script shows how far its downloads into a file are, and nothing for what it captures", async () => {
  const folderWithSpaces = join(scratch, "with spaces");
  const programs = join(folderWithSpaces, "my programs");
  mkdirSync(programs, { recursive: true });
  symlinkSync(Bun.which("curl")!, join(programs, "curl"));
  const downloaded = join(folderWithSpaces, "the download");
  const server = await vendorServer(
    [
      "set -e",
      'curl -fsSL -o "$DOWNLOADED" "$SERVER/file"',
      'echo "<captured>" >&2',
      'listing=$(curl -fsSL "$SERVER/listing")',
      'echo "$listing"',
      'curl -fsSL -o "$DOWNLOADED.listing" -- "$SERVER/listing"',
      'echo "<missing>" >&2',
      'curl -fsSL --output "$DOWNLOADED.missing" "$SERVER/missing"',
    ].join("\n"),
  );
  const [shell, flag, script, name, , interpreter] = officialInstaller("claude", process.platform, {}).command;
  const run = Bun.spawn([shell!, flag!, script!, name!, `${server.url}/install.sh`, interpreter!], {
    env: { PATH: `${programs}:/usr/bin:/bin`, HOME: folderWithSpaces, TMPDIR: folderWithSpaces, SERVER: server.url, DOWNLOADED: downloaded },
    stdout: "pipe",
    stderr: "pipe",
  });

  let stderr = "";
  const percentages = new Set<number>();
  const decoder = new TextDecoder();
  for await (const chunk of run.stderr) {
    stderr = withMoreOutput(stderr, decoder.decode(chunk, { stream: true }));
    const percent = downloadPercent(stderr);
    if (percent !== null) percentages.add(percent);
  }
  const [stdout, status] = await Promise.all([new Response(run.stdout).text(), run.exited]);
  server.close();

  const read = [...percentages];
  expect(read.filter((percent) => percent > 0 && percent < 100).length).toBeGreaterThan(1);
  expect(read).toEqual(read.toSorted((a, b) => a - b));
  expect(read.at(-1)).toBe(100);
  expect(readFileSync(downloaded).equals(Buffer.concat(Array(PIECES).fill(PIECE)))).toBe(true);
  expect(stdout).toBe("release-1.2.3\n");
  expect(readFileSync(`${downloaded}.listing`, "utf8")).toBe("release-1.2.3");
  expect(stderr).toContain("<captured>\n<missing>\n");
  expect(stderr).toContain("curl: (22) The requested URL returned error: 404");
  expect(status).toBe(22);
});

test.skipIf(process.platform !== "win32")("on Windows a vendor's script shows how far its downloads into a file are, and a missing file fails as before", async () => {
  const server = await vendorServer("");
  const downloaded = join(scratch, "the download");
  const { command, env } = officialInstaller("codex", "win32", process.env as Record<string, string>);
  const vendorScript = [
    "Invoke-WebRequest -UseBasicParsing -Uri ($env:SERVER + '/file') -OutFile $env:DOWNLOADED -TimeoutSec 30",
    "Write-Output ('listing ' + (Invoke-WebRequest -UseBasicParsing -Uri ($env:SERVER + '/listing')).Content.Length)",
    "try { Invoke-WebRequest -UseBasicParsing -Uri ($env:SERVER + '/missing') -OutFile ($env:DOWNLOADED + '.missing') -ErrorAction Stop } catch { exit 7 }",
  ].join("\n");
  const run = Bun.spawn([...command.slice(0, -1), command.at(-1)!.replace("irm https://chatgpt.com/codex/install.ps1 | iex", vendorScript)], {
    env: { ...env, SERVER: server.url, DOWNLOADED: downloaded },
    stdout: "pipe",
    stderr: "pipe",
  });

  let stdout = "";
  const percentages = new Set<number>();
  const decoder = new TextDecoder();
  for await (const chunk of run.stdout) {
    stdout = withMoreOutput(stdout, decoder.decode(chunk, { stream: true }));
    const percent = downloadPercent(stdout);
    if (percent !== null) percentages.add(percent);
  }
  const [stderr, status] = await Promise.all([new Response(run.stderr).text(), run.exited]);
  server.close();

  const read = [...percentages];
  expect(read.filter((percent) => percent > 0 && percent < 100).length, stderr).toBeGreaterThan(1);
  expect(read.at(-1)).toBe(100);
  expect(readFileSync(downloaded).equals(Buffer.concat(Array(PIECES).fill(PIECE)))).toBe(true);
  expect(logTail(stdout)).toBe("listing 13");
  expect(status).toBe(7);
}, 60_000);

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
