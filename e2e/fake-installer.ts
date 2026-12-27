/**
 * Stands in for a vendor's installer: copies the program at FAKE_INSTALLER_PROGRAM to FAKE_INSTALLER_TARGET, once no
 * file is at FAKE_INSTALLER_HELD_BY. While a file is at FAKE_INSTALLER_FAILS_WHILE it fails as a download does.
 */
import { chmodSync, copyFileSync, existsSync } from "node:fs";

while (existsSync(process.env.FAKE_INSTALLER_HELD_BY!)) await Bun.sleep(100);
if (existsSync(process.env.FAKE_INSTALLER_FAILS_WHILE!)) {
  console.error("curl: (6) Could not resolve host: gh.io");
  process.exit(6);
}
copyFileSync(process.env.FAKE_INSTALLER_PROGRAM!, process.env.FAKE_INSTALLER_TARGET!);
chmodSync(process.env.FAKE_INSTALLER_TARGET!, 0o755);
