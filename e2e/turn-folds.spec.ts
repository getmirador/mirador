import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { addWorkspace, createProfile, currentMatch, openSettings, sendMessage, signIn, waitForTurnToEnd } from "./helpers.ts";
import { TestHost, writeBunProgram } from "./test-host.ts";

const host = new TestHost({ fakePrograms: true });

test.beforeAll(async () => {
  writeBunProgram(host.fakeProgramsDir, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"), { FAKE_ACP_PROMPTS: join(host.root, "prompts") });
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

const timeline = (page: Page) => page.locator(".timeline:visible");
const foldLines = (page: Page) => timeline(page).locator(".turn-fold");
const said = (page: Page, text: string) => timeline(page).locator(".message.agent").getByText(text, { exact: true });
const step = (page: Page, title: string) => timeline(page).locator("details.tool", { hasText: title });

const sendSteps = (page: Page, steps: Record<string, string>[]) => sendMessage(page, `WRITE ${JSON.stringify(steps)}`);

async function switchFolding(page: Page, on: boolean) {
  const settings = await openSettings(page, "Transcript");
  const toggle = settings.getByRole("checkbox", { name: "Fold finished turns" });
  await expect(toggle).toBeChecked({ checked: !on });
  await toggle.setChecked(on);
  await page.keyboard.press("Escape");
}

test("a finished turn's steps fold into one line once Settings says so, and open again where the reader wants them", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, "fake", "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "fake · opencode" });
  await page.getByRole("button", { name: "+ New conversation" }).click();
  await sendSteps(page, [{ read: "plan.md" }, { say: "The plan names one file." }, { edit: "{{folder}}/notes.md", content: "noted" }, { say: "The notes are written." }]);
  await waitForTurnToEnd(page);
  const [firstLine, secondLine] = [foldLines(page).first(), foldLines(page).nth(1)];

  await test.step("by default every step stays in sight", async () => {
    await expect(said(page, "The notes are written.")).toBeVisible();
    await expect(step(page, "Read plan.md")).toBeVisible();
    await expect(foldLines(page)).toHaveCount(0);
  });

  await test.step("switched on in Settings › Transcript, one line stands for them between the message and the answer", async () => {
    await switchFolding(page, true);
    await expect(firstLine).toHaveText(/^2 steps · \d+ s · 1 file edited$/);
    await expect(timeline(page).locator("details.tool")).toHaveCount(0);
    await expect(said(page, "The plan names one file.")).toHaveCount(0);
    const answer = timeline(page).locator(".timeline-entry").filter({ has: page.locator(".message.agent", { hasText: "The notes are written." }) });
    await expect(answer.locator(".author")).toContainText("opencode");
    const [lineBox, answerBox] = [(await firstLine.boundingBox())!, (await answer.boundingBox())!];
    expect(answerBox.y - (lineBox.y + lineBox.height), "the folded entries take no room").toBeLessThan(24);
  });

  await test.step("a click on the line shows the steps under it, and another folds them again, the line staying where it is", async () => {
    const top = (await firstLine.boundingBox())!.y;
    await firstLine.click();
    await expect(firstLine).toHaveAttribute("aria-expanded", "true");
    await expect(step(page, "Read plan.md")).toBeVisible();
    await expect(said(page, "The plan names one file.")).toBeVisible();
    expect(Math.abs((await firstLine.boundingBox())!.y - top)).toBeLessThan(2);
    await firstLine.click();
    await expect(firstLine).toHaveAttribute("aria-expanded", "false");
    await expect(step(page, "Read plan.md")).toHaveCount(0);
  });

  await test.step("a running turn shows its steps, which fold once it is finished", async () => {
    const finish = join(host.root, "finish-at-the-bottom");
    await sendSteps(page, [{ read: "second.md" }, { read: "third.md" }, { waitFor: finish }, { say: Array.from({ length: 60 }, (_, line) => `Line ${line + 1} of the answer.`).join("\n\n") }]);
    await expect(step(page, "Read third.md")).toBeVisible();
    await expect(foldLines(page)).toHaveCount(1);
    writeFileSync(finish, "");
    await waitForTurnToEnd(page);
    await expect(secondLine).toHaveText(/^2 steps · \d+ s$/);
    await expect(step(page, "Read third.md")).toHaveCount(0);
    await expect(said(page, "Line 60 of the answer.")).toBeInViewport();
  });

  await test.step("one that finishes while the reader is further up stays open, and what they read stays in place", async () => {
    const finish = join(host.root, "finish-further-up");
    const longStep = Array.from({ length: 60 }, (_, line) => `Line ${line + 1} of the step.`).join("\n\n");
    await sendSteps(page, [{ read: "fourth.md" }, { say: longStep }, { read: "fifth.md" }, { waitFor: finish }, { say: "All five are read." }]);
    await expect(step(page, "Read fifth.md")).toBeVisible();
    const readLine = said(page, "Line 20 of the step.");
    await readLine.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await expect(page.getByRole("button", { name: "Jump to the latest" })).toBeVisible();
    const top = (await readLine.boundingBox())!.y;
    writeFileSync(finish, "");
    await waitForTurnToEnd(page);
    await expect(foldLines(page).nth(2)).toHaveAttribute("aria-expanded", "true");
    await expect(step(page, "Read fifth.md")).toHaveCount(1);
    expect(Math.abs((await readLine.boundingBox())!.y - top), "the line that comes in above doesn't move it").toBeLessThan(2);
  });

  await test.step("find opens a fold that holds a match, which stays open once the find bar is closed", async () => {
    await page.keyboard.press("Control+KeyF");
    const bar = page.getByRole("search");
    await bar.getByLabel("Find in this conversation").fill("Read plan.md");
    await expect(bar.locator(".find-tally")).toHaveText("1 of 1");
    expect(await currentMatch(page)).toMatchObject({ text: "Read plan.md", inView: true });
    await expect(firstLine).toHaveAttribute("aria-expanded", "true");
    await expect(secondLine).toHaveAttribute("aria-expanded", "false");
    await expect(firstLine, "folding it would hide what find shows").toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(bar).toHaveCount(0);
    await expect(firstLine).toBeEnabled();
    await expect(firstLine).toHaveAttribute("aria-expanded", "true");
    await expect(step(page, "Read plan.md")).toBeInViewport();
  });

  await test.step("closing find folds the other turns it held open, and the match on show stays where it is", async () => {
    await page.keyboard.press("Control+KeyF");
    const bar = page.getByRole("search");
    await bar.getByLabel("Find in this conversation").fill("Read ");
    await expect(secondLine).toHaveAttribute("aria-expanded", "true");
    await expect(bar.locator(".find-tally")).toHaveText(/^\d+ of 5$/);
    expect(await currentMatch(page), "the newest match is on show").toMatchObject({ entry: expect.stringContaining("fifth.md"), inView: true });
    const top = (await step(page, "Read fifth.md").boundingBox())!.y;
    await page.keyboard.press("Escape");
    await expect(bar).toHaveCount(0);
    await expect(secondLine).toHaveAttribute("aria-expanded", "false");
    expect(Math.abs((await step(page, "Read fifth.md").boundingBox())!.y - top)).toBeLessThan(2);
  });

  await test.step("the choice outlasts a reload, which folds every finished turn again, and switched off all steps are back", async () => {
    await page.reload();
    await expect(foldLines(page)).toHaveCount(3);
    await expect(timeline(page).locator("details.tool")).toHaveCount(0);
    await switchFolding(page, false);
    await expect(foldLines(page)).toHaveCount(0);
    await expect(timeline(page).locator("details.tool")).toHaveCount(6);
  });
});
