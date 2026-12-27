/** Colours, cursor moves and terminal hyperlinks, which programs print even into a pipe. */
const terminalCodes = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

export const withoutTerminalCodes = (text: string) => text.replace(terminalCodes, "");

/** A link or a code counts once something follows it, as what was printed so far may stop half way through one. */
const completeLink = /https:\/\/[^\s"'<>`]+(?=[\s"'<>`])/g;
const completeDeviceCode = /(?<![\w-])[A-Z0-9]{4}-[A-Z0-9]{4,5}(?=[^\w-])/;
const punctuationAfterLink = /[.,;:!?)\]}]+$/;
const anyLink = /https?:\/\/\S+/g;

function isElsewhereThanThisComputer(link: string) {
  if (!URL.canParse(link)) return false;
  const { hostname } = new URL(link);
  return !["localhost", "127.0.0.1", "0.0.0.0", "[::1]"].includes(hostname) && !hostname.endsWith(".localhost");
}

/** The sign-in page a program named, and the device code to enter there where it shows one. */
export function signInPageIn(output: string, { showsDeviceCode }: { showsDeviceCode: boolean }): { link: string | null; code: string | null } {
  const text = withoutTerminalCodes(output);
  const link =
    [...text.matchAll(completeLink)].map(([match]) => match.replace(punctuationAfterLink, "")).find(isElsewhereThanThisComputer) ?? null;
  const code = showsDeviceCode ? (completeDeviceCode.exec(text.replace(anyLink, " "))?.[0] ?? null) : null;
  return { link, code };
}

const linkWithSecrets = /(https?:\/\/[^\s?#"'<>`]+)[?#][^\s"'<>`]*/g;
const deviceCodes = /(?<![\w-])[A-Z0-9]{4}-[A-Z0-9]{4,5}(?![\w-])/g;

/** Claude Code takes `code#state`, and may name either half alone. */
const partsOf = (pasted: string) => [pasted, ...pasted.split("#").filter((part) => part.length >= 8)];

/** Without what would let someone else sign in: every link's query, device codes, and whatever the user pasted. */
export function scrubbed(text: string, pasted: string[] = []) {
  return pasted
    .flatMap(partsOf)
    .reduce((rest, secret) => rest.replaceAll(secret, "…"), withoutTerminalCodes(text))
    .replace(linkWithSecrets, "$1?…")
    .replace(deviceCodes, "…");
}

const LOG_LINES = 20;
const LOG_LINE_CHARS = 500;

export const logTail = (output: string, pasted: string[] = []) =>
  scrubbed(output, pasted)
    .split(/\r\n|\r|\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-LOG_LINES)
    .map((line) => line.slice(0, LOG_LINE_CHARS))
    .join("\n");

const KEPT_OUTPUT_CHARS = 64_000;

/** Cut where a line starts, as half a link would lose the https that marks its query as secret. */
export function withMoreOutput(kept: string, printed: string) {
  const all = kept + printed;
  if (all.length <= KEPT_OUTPUT_CHARS) return all;
  const cut = all.slice(-KEPT_OUTPUT_CHARS);
  const lineStart = cut.search(/[\r\n]/);
  return lineStart === -1 ? "" : cut.slice(lineStart + 1);
}
