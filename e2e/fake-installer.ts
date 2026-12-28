/**
 * Stands in for a vendor's installer: copies the program at FAKE_INSTALLER_PROGRAM to FAKE_INSTALLER_TARGET, once no
 * file is at FAKE_INSTALLER_HELD_BY. A percentage written into that file is drawn as curl draws it. While a file is at
 * FAKE_INSTALLER_FAILS_WHILE it fails as a download does.
 */
import { chmodSync, copyFileSync, existsSync, readFileSync } from "node:fs";

const percentageHeldAt = () => {
  try {
    return readFileSync(process.env.FAKE_INSTALLER_HELD_BY!, "utf8");
  } catch {
    return null;
  }
};

let drawn = "";
for (let percentage = percentageHeldAt(); percentage !== null; percentage = percentageHeldAt()) {
  if (percentage && percentage !== drawn) process.stderr.write(`\r##########  ${percentage}%`);
  drawn = percentage;
  await Bun.sleep(100);
}
if (existsSync(process.env.FAKE_INSTALLER_FAILS_WHILE!)) {
  console.error("curl: (6) Could not resolve host: gh.io");
  process.exit(6);
}
copyFileSync(process.env.FAKE_INSTALLER_PROGRAM!, process.env.FAKE_INSTALLER_TARGET!);
chmodSync(process.env.FAKE_INSTALLER_TARGET!, 0o755);
