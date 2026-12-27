/**
 * Stands in for a vendor's program, `copilot` or `agy`: it answers --version, signs in as the real one does on pipes,
 * and otherwise is the fake ACP agent, which refuses sessions until FAKE_ACP_SIGNED_IN_FILE is there.
 *
 * `copilot login` prints a page and a device code, and finishes once a file is at FAKE_VENDOR_APPROVED_FILE.
 * `agy acp --login` prints a page, and finishes once FAKE_VENDOR_PASTED_CODE is written to it.
 * A sign-in writes its pid to FAKE_VENDOR_PID_FILE.
 */
import { existsSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);

const finishSignIn = () => {
  writeFileSync(process.env.FAKE_ACP_SIGNED_IN_FILE!, "");
  process.exit(0);
};

async function signInWithADeviceCode() {
  writeFileSync(process.env.FAKE_VENDOR_PID_FILE!, String(process.pid));
  console.log("To authenticate, visit https://github.com/login/device and enter code \x1b[1mABCD-1234\x1b[0m.");
  while (!existsSync(process.env.FAKE_VENDOR_APPROVED_FILE!)) await Bun.sleep(100);
  finishSignIn();
}

async function signInWithAPastedCode() {
  writeFileSync(process.env.FAKE_VENDOR_PID_FILE!, String(process.pid));
  console.log("Open https://accounts.google.com/o/oauth2/v2/auth?client_id=fake&state=private and paste the code it gives you:");
  for await (const line of console) {
    if (line === process.env.FAKE_VENDOR_PASTED_CODE) finishSignIn();
    console.log(`That is not the code: ${line}`);
    process.exit(1);
  }
}

if (args[0] === "--version") console.log("99.0.0");
else if (args[0] === "login") await signInWithADeviceCode();
else if (args.includes("--login")) await signInWithAPastedCode();
else await import("./fake-acp-agent.ts");
