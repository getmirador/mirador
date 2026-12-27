import { expect, test } from "bun:test";
import { logTail, scrubbed, signInPageIn, withMoreOutput } from "../host/guided-start/output.ts";

const codexSignIn = [
  "Starting local login server on http://localhost:1455.",
  "If your browser did not open, navigate to this URL to authenticate:",
  "",
  "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_123&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=s3cr3t",
  "",
].join("\n");

const codexDeviceSignIn = [
  "Follow these steps to sign in with ChatGPT using device code authorization:",
  "\x1b[94m1. Open this link in your browser and sign in to your account\x1b[0m",
  "   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m",
  "2. Enter this one-time code (expires in 15 minutes)",
  "   \x1b[94mAB12-CD345\x1b[0m",
  "",
].join("\n");

const claudeSignIn = [
  "Opening browser to sign in…",
  "If the browser didn't open, visit: https://claude.ai/oauth/authorize?code=true&client_id=9d1c&state=abcdef",
  "Paste code here if prompted > ",
].join("\n");

const copilotSignIn = "To authenticate, visit https://github.com/login/device and enter code WXYZ-1234.\nWaiting for authorization...\n";

const antigravitySignIn = "Visit the following URL to authorize:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=42&state=xyz\n\nEnter the authorization code: ";

const page = (output: string, showsDeviceCode = false) => signInPageIn(output, { showsDeviceCode });

test("each program's sign-in output names its page, not the server on this computer", () => {
  expect(page(codexSignIn).link).toBe(
    "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_123&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=s3cr3t",
  );
  expect(page(claudeSignIn).link).toBe("https://claude.ai/oauth/authorize?code=true&client_id=9d1c&state=abcdef");
  expect(page(antigravitySignIn).link).toBe("https://accounts.google.com/o/oauth2/auth?client_id=42&state=xyz");
  expect(page("Listening on https://localhost:8443/callback\n").link).toBeNull();
  expect(page("Listening on https://127.0.0.1/callback then open https://example.com/sign-in.\n").link).toBe("https://example.com/sign-in");
});

test("a device code is read where the program signs in with one, through its colours", () => {
  expect(page(codexDeviceSignIn, true)).toEqual({ link: "https://auth.openai.com/codex/device", code: "AB12-CD345" });
  expect(page(copilotSignIn, true)).toEqual({ link: "https://github.com/login/device", code: "WXYZ-1234" });
  expect(page(codexDeviceSignIn, false).code).toBeNull();
  expect(page("https://example.com/AAAA-BBBB\n", true).code).toBeNull();
});

test("a link or a code still being printed is not given yet", () => {
  expect(page("Visit https://claude.ai/oauth/auth")).toEqual({ link: null, code: null });
  expect(page("code WXYZ-12", true).code).toBeNull();
  expect(page("code WXYZ-1234", true).code).toBeNull();
});

test("what is kept of the output holds no query of a link, no device code and nothing the user pasted", () => {
  const output = `${codexSignIn}${codexDeviceSignIn}${claudeSignIn}\nGot s3cret-code-part#state-part-here, then s3cret-code-part alone\nenter WXYZ-1234\nsee https://example.com/a#token=abc`;

  const kept = scrubbed(output, ["s3cret-code-part#state-part-here"]);

  for (const secret of ["s3cr3t", "state=abcdef", "AB12-CD345", "WXYZ-1234", "s3cret-code-part", "state-part-here", "token=abc", "\x1b"]) {
    expect(kept).not.toContain(secret);
  }
  expect(kept).toContain("https://auth.openai.com/oauth/authorize?…");
  expect(kept).toContain("https://claude.ai/oauth/authorize?…");
  expect(kept).toContain("https://auth.openai.com/codex/device");
});

test("the log keeps the last lines, however they end", () => {
  const output = Array.from({ length: 30 }, (_, line) => `line ${line}`).join("\n") + "\r 50%\r100%\n\n";

  const lines = logTail(output).split("\n");

  expect(lines).toHaveLength(20);
  expect(lines[0]).toBe("line 12");
  expect(lines.at(-1)).toBe("100%");
});

test("output too long to keep is cut where a line starts, so no link loses the start that marks its query", () => {
  const link = "https://example.com/sign-in?secret=abc";
  const kept = withMoreOutput(`${"x".repeat(63_990)}\n${link}\n`, `${"y".repeat(20)}\n`);

  expect(kept).toBe(`${link}\n${"y".repeat(20)}\n`);
  expect(withMoreOutput("", "z".repeat(70_000))).toBe("");
});
