import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { addWorkspace, createProfile, signIn, startConversation } from "./helpers.ts";
import { TestHost, writeBunProgram } from "./test-host.ts";

const host = new TestHost({ fakePrograms: true });
const inProject = (path: string) => join(host.projectDir, path);

const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const PNG_2X2 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGP4z8AARAxg8j8AG/ID/fPnS7EAAAAASUVORK5CYII=", "base64");

const git = (...args: string[]) => execFileSync("git", ["-C", host.projectDir, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);

const changes = (page: Page) => page.locator(".canvas-panel:visible .changes");
const fileRow = (page: Page, path: string) => changes(page).locator(`.changed-file[data-path=${JSON.stringify(path)}]`);
const image = (page: Page) => changes(page).locator(".changes-diff .project-image img");
const expectImageWidth = (page: Page, width: number) => expect.poll(() => image(page).evaluate((shown: HTMLImageElement) => shown.complete && shown.naturalWidth)).toBe(width);

test.beforeAll(async () => {
  writeBunProgram(host.fakeProgramsDir, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"), { FAKE_ACP_PROMPTS: join(host.root, "prompts") });
  mkdirSync(inProject("art"), { recursive: true });
  for (const name of ["kept.png", "redrawn.png", "removed.png"]) writeFileSync(inProject(`art/${name}`), PNG_1X1);
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");
  writeFileSync(inProject("art/redrawn.png"), PNG_2X2);
  writeFileSync(inProject("art/new shot #1.png"), PNG_2X2);
  writeFileSync(inProject("art/data.bin"), new Uint8Array([0, 1, 2, 3]));
  rmSync(inProject("art/removed.png"));
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

test("Changes shows an image itself under its row, new, changed or unchanged, enlarges it on a click, and shows it again once it is redrawn", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, "changed images", "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "changed images · opencode" });
  await startConversation(page, { withModels: false });
  await changes(page).getByRole("button", { name: "Uncommitted" }).click();
  const diff = changes(page).locator(".changes-diff");

  await test.step("a new image, whose name an address has to encode", async () => {
    await fileRow(page, "art/new shot #1.png").click();
    await expectImageWidth(page, 2);
    await expect(diff).not.toContainText("Not shown");
    await expect(diff.getByRole("button", { name: "Unified" }), "an image has no lines to lay out").toHaveCount(0);
  });

  await test.step("a click enlarges it, and Esc closes it again", async () => {
    await diff.getByRole("button", { name: "Enlarge art/new shot #1.png" }).click();
    const preview = page.getByRole("dialog", { name: "Image" });
    await expect(preview.locator("img")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(preview).toHaveCount(0);
  });

  await test.step("a changed image shows as it is now, and again once it is written anew", async () => {
    await fileRow(page, "art/redrawn.png").click();
    await expectImageWidth(page, 2);
    await expect(diff).not.toContainText("No line changes.");
    writeFileSync(inProject("art/redrawn.png"), Buffer.concat([PNG_1X1, Buffer.from("drawn anew")]));
    await changes(page).getByRole("button", { name: "Refresh" }).click();
    await expectImageWidth(page, 1);
  });

  await test.step("an unchanged image", async () => {
    await fileRow(page, "art/kept.png").click();
    await expect(diff).toContainText("No changes in this file.");
    await expectImageWidth(page, 1);
  });

  await test.step("a deleted image and a file that is no image still say why nothing shows", async () => {
    await fileRow(page, "art/removed.png").click();
    await expect(diff).toContainText("Not shown: a binary or very large file.");
    await expect(image(page)).toHaveCount(0);
    await fileRow(page, "art/data.bin").click();
    await expect(diff.locator(".edited-file h3")).toHaveText("art/data.bin");
    await expect(diff).toContainText("Not shown: a binary or very large file.");
    await expect(image(page)).toHaveCount(0);
  });
});
