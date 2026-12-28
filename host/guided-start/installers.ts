import { win32 } from "node:path";
import type { StarterHarness } from "../../shared/guided-start.ts";

export type InstallerCommand = { command: string[]; env: Record<string, string> };

type OfficialInstaller = {
  unix: { url: string; shell: "sh" | "bash" };
  /** What Windows PowerShell 5.1 runs; without double quotes, which would need quoting on its command line. */
  windows: string;
  env?: Record<string, string>;
};

const windowsScript = (url: string) => `irm ${url} | iex`;

const copilotFromWinget =
  "winget install --id GitHub.Copilot --exact --source winget --silent --accept-package-agreements --accept-source-agreements --disable-interactivity";

/** opencode has no installer script for Windows, so its newest release is unpacked where its own installer puts it. */
const opencodeFromRelease = [
  "$release = Invoke-RestMethod -Uri 'https://api.github.com/repos/anomalyco/opencode/releases/latest' -Headers @{ 'User-Agent' = 'mirador' }",
  "$name = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'opencode-windows-arm64.zip' } else { 'opencode-windows-x64.zip' }",
  "$asset = $release.assets | Where-Object { $_.name -eq $name } | Select-Object -First 1",
  "if (-not $asset) { throw ('The newest opencode release has no ' + $name) }",
  "if ($asset.digest -notmatch '^sha256:[0-9a-fA-F]{64}$') { throw ('The release gives no checksum for ' + $name) }",
  "$zip = Join-Path ([IO.Path]::GetTempPath()) ('opencode-' + [guid]::NewGuid() + '.zip')",
  "try {",
  "  Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile $zip",
  "  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash -ne $asset.digest.Substring(7)) { throw 'The download does not match its checksum' }",
  "  $bin = Join-Path $env:USERPROFILE '.opencode\\bin'",
  "  New-Item -ItemType Directory -Force -Path $bin | Out-Null",
  "  Expand-Archive -LiteralPath $zip -DestinationPath $bin -Force",
  "} finally {",
  "  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue",
  "}",
].join("\n");

const officialInstallers: Record<StarterHarness, OfficialInstaller> = {
  codex: {
    unix: { url: "https://chatgpt.com/codex/install.sh", shell: "sh" },
    windows: windowsScript("https://chatgpt.com/codex/install.ps1"),
    env: { CODEX_NON_INTERACTIVE: "1" },
  },
  claude: { unix: { url: "https://claude.ai/install.sh", shell: "bash" }, windows: windowsScript("https://claude.ai/install.ps1") },
  antigravity: {
    unix: { url: "https://antigravity.google/cli/install.sh", shell: "bash" },
    windows: windowsScript("https://antigravity.google/cli/install.ps1"),
  },
  copilot: { unix: { url: "https://gh.io/copilot-install", shell: "bash" }, windows: copilotFromWinget },
  opencode: { unix: { url: "https://opencode.ai/install", shell: "bash" }, windows: opencodeFromRelease },
};

/**
 * The vendors' scripts download their programs silently, so this goes before curl on their PATH alone. The options that
 * undo `-s` have to come after it, where a `--` would make them addresses to download.
 */
const curlShowingProgressIntoFiles = [
  "#!/bin/sh",
  "into_file=",
  'for argument in "$@"; do',
  '  case "$argument" in',
  "    -o) into_file=yes ;;",
  "    --output) into_file=yes ;;",
  '    --) exec "$MIRADOR_REAL_CURL" "$@" ;;',
  "  esac",
  "done",
  'if [ -n "$into_file" ]; then set -- "$@" --no-silent --progress-bar; fi',
  'exec "$MIRADOR_REAL_CURL" "$@"',
];

/**
 * The same for the vendors' PowerShell scripts, drawn as curl draws it: the download itself stays the cmdlet's own, and
 * beside it a second thread compares the file with the size the server names, and draws nothing once the download ended.
 * It asks on a connection of its own, as Windows allows two for each server, which the vendor's script may already hold.
 */
const invokeWebRequestShowingProgressIntoFiles = [
  "function Invoke-WebRequest {",
  "  $file = $null; $uri = $null; $drawing = $null; $download = @{ Ended = $false }",
  "  for ($at = 0; $at -lt $args.Count - 1; $at++) {",
  "    if ($args[$at] -eq '-OutFile') { $file = $args[$at + 1] }",
  "    if ($args[$at] -eq '-Uri') { $uri = $args[$at + 1] }",
  "  }",
  "  if ($file -and $uri) {",
  "    $drawing = [PowerShell]::Create().AddScript({",
  "      param($uri, $file, $download)",
  "      try {",
  "        $request = [Net.WebRequest]::Create($uri)",
  "        $request.Method = 'HEAD'",
  "        $request.UserAgent = 'mirador'",
  "        $request.Timeout = 15000",
  "        $request.KeepAlive = $false",
  "        $request.ConnectionGroupName = 'mirador'",
  "        $answer = $request.GetResponse()",
  "        $size = $answer.ContentLength",
  "        $answer.Close()",
  "        while ($size -gt 0 -and -not $download.Ended) {",
  "          Start-Sleep -Milliseconds 300",
  "          [Threading.Monitor]::Enter($download)",
  "          try {",
  "            if (-not $download.Ended -and [IO.File]::Exists($file)) {",
  "              $arrived = (New-Object IO.FileInfo $file).Length",
  "              [Console]::Out.Write([char]13 + '# ' + [Math]::Min(99, [Math]::Floor(100 * $arrived / $size)) + '.0%')",
  "            }",
  "          } finally { [Threading.Monitor]::Exit($download) }",
  "        }",
  "      } catch {}",
  "    }).AddArgument([string]$uri).AddArgument([string]$file).AddArgument($download)",
  "    $null = $drawing.BeginInvoke()",
  "  }",
  "  $last = ''",
  "  try {",
  "    Microsoft.PowerShell.Utility\\Invoke-WebRequest @args",
  "    $last = [char]13 + '# 100.0%'",
  "  } finally {",
  "    if ($drawing) {",
  "      [Threading.Monitor]::Enter($download)",
  "      try {",
  "        $download.Ended = $true",
  "        [Console]::Out.Write($last + [char]10)",
  "      } finally { [Threading.Monitor]::Exit($download) }",
  "    }",
  "  }",
  "}",
].join("\n");

/** A pipe from curl into a shell would hide a failed download, so the script is downloaded first. */
const downloadThenRun = [
  "set -e",
  "scratch=$(mktemp -d)",
  `trap 'rm -rf "$scratch"' EXIT`,
  "trap 'exit 1' HUP INT TERM",
  'curl -fsSL "$1" -o "$scratch/install"',
  "real_curl=$(command -v curl)",
  'mkdir "$scratch/bin"',
  `cat > "$scratch/bin/curl" <<'CURL'`,
  ...curlShowingProgressIntoFiles,
  "CURL",
  'chmod +x "$scratch/bin/curl"',
  'MIRADOR_REAL_CURL="$real_curl" PATH="$scratch/bin:$PATH" "$2" "$scratch/install"',
].join("\n");

const variableNamed = (env: Record<string, string>, wanted: string) =>
  Object.entries(env).find(([name]) => name.toUpperCase() === wanted.toUpperCase())?.[1];

/** By its full path, as the shell the host would pick on Windows is Git Bash or PowerShell 7. */
const windowsPowerShell = (env: Record<string, string>) =>
  win32.join(variableNamed(env, "SystemRoot") ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/** A PSModulePath inherited from PowerShell 7 keeps Windows PowerShell 5.1 from loading its own modules. */
const withoutInheritedModulePath = (env: Record<string, string>) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"));

/** Windows PowerShell 5.1 on an older Windows 10 offers TLS 1.0 alone, which the vendors' servers refuse. */
const ALLOW_TLS_1_2 = "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12";

export function officialInstaller(harness: StarterHarness, platform: NodeJS.Platform, env: Record<string, string>): InstallerCommand {
  const installer = officialInstallers[harness];
  const installerEnv = { ...env, ...installer.env };
  if (platform !== "win32") {
    return { command: ["/bin/sh", "-c", downloadThenRun, "mirador-install", installer.unix.url, installer.unix.shell], env: installerEnv };
  }
  const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'\n${ALLOW_TLS_1_2}\n${invokeWebRequestShowingProgressIntoFiles}\n${installer.windows}`;
  return {
    command: [windowsPowerShell(env), "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    env: withoutInheritedModulePath(installerEnv),
  };
}

/** `override` is what tests put in place of the official installer: a program, or "off" to refuse installing; null for that. */
export function installerCommand(
  harness: StarterHarness,
  override: string | undefined,
  platform: NodeJS.Platform,
  env: Record<string, string>,
): InstallerCommand | null {
  if (override === "off") return null;
  if (override) return { command: [override], env };
  return officialInstaller(harness, platform, env);
}
