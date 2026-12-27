import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import { openProfiles, signIn } from "./helpers.ts";
import { bunProgramPath, pathOf, programOnPath, programOnRegistryPath, scratchPath, TestHost, writeBunProgram } from "./test-host.ts";

const scratch = scratchPath("agent-installed-later");
const home = join(scratch, "home");
const programs = join(scratch, "programs");
const onWindows = process.platform === "win32";
const systemFolders = onWindows ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"];
const host = new TestHost({
  withoutProfiles: true,
  environment: { HOME: home, ...(onWindows && { USERPROFILE: home }), ...pathOf([programs, dirname(programOnPath("bun")), ...systemFolders]) },
});

const install = (agent: string) => writeBunProgram(programs, agent, join(import.meta.dirname, "fake-acp-agent.ts"));
const uninstall = (agent: string) => rmSync(bunProgramPath(programs, agent));
const piIn = (editor: Locator) => editor.getByLabel("Profile agent").locator('option[value="pi"]');

test.beforeAll(async () => {
  mkdirSync(home, { recursive: true });
  install("codex");
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
  rmSync(scratch, { recursive: true, force: true });
});

test("an agent installed while a new profile is open can be picked without reloading the page", async ({ page }) => {
  test.skip(onWindows && programOnRegistryPath("pi") !== "", "This Windows machine has a pi on the PATH its registry holds, where the host looks too");
  await signIn(page, host);
  await page.getByRole("button", { name: "I'm a developer, I'll set it up myself" }).click();

  await test.step("on the first profile's page, it shows once installed and goes once removed", async () => {
    const setUp = page.locator(".first-profile");
    await expect(piIn(setUp)).toHaveText("pi (not installed)");
    install("pi");
    await expect(piIn(setUp)).toHaveText("pi");
    await expect(piIn(setUp)).toBeEnabled();
    uninstall("pi");
    await expect(piIn(setUp)).toHaveText("pi (not installed)");
    await setUp.getByLabel("Profile agent").selectOption("codex");
    await setUp.getByRole("button", { name: "Create profile" }).click();
    await expect(setUp).toHaveCount(0);
  });

  await test.step("in the Profiles dialog, it can be picked and what was typed stays", async () => {
    const dialog = await openProfiles(page);
    await dialog.locator(".profile-list li", { hasText: "+ New profile" }).click();
    await dialog.getByLabel("Profile name").fill("Mine");
    await expect(piIn(dialog)).toHaveText("pi (not installed)");
    install("pi");
    await expect(piIn(dialog)).toHaveText("pi");
    await dialog.getByLabel("Profile agent").selectOption("pi");
    await expect(dialog.getByLabel("Profile name")).toHaveValue("Mine");
  });
});
