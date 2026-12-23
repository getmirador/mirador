import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { addWorkspace, createProfile, sendMessage, signIn } from "./helpers.ts";
import { TestHost, writeBunProgram } from "./test-host.ts";

const SCREENSHOT = "iVBORw0KGgoAAAANSUhEUgAAACgAAAAUCAIAAABwJOjsAAAAJElEQVR42mPQz387IIhh1OJRi0ctHrV41OJRi0ctHrV45FgMAGc70p3BL8OtAAAAAElFTkSuQmCC";

const host = new TestHost({ fakePrograms: true });
const turnMayEnd = join(host.root, "turn-may-end");

test.beforeAll(async () => {
  writeBunProgram(host.fakeProgramsDir, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"), { FAKE_ACP_PROMPTS: join(host.root, "prompts") });
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

test("a screenshot of the computer shows while its turn runs, and says it was deleted once the turn ended", async ({ page, request: signedOut }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, "desk", "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "desk · opencode" });
  const previousUrl = page.url();
  await page.getByRole("button", { name: "+ New conversation" }).click();
  await expect(page).not.toHaveURL(previousUrl);
  const status = page.locator(".chat-header:visible .badge");
  const card = page.locator(".tool:visible", { hasText: "computer_look" });
  const screenshot = card.locator("img.computer-shot");

  const look = { title: "canvas_computer_look", kind: "other", rawInput: {}, content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: SCREENSHOT } }], thenWaitFor: turnMayEnd };
  await sendMessage(page, `RUN TOOLS ${JSON.stringify([look])}`);
  await card.locator("summary").click();
  await expect.poll(() => screenshot.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(40);
  const link = (await screenshot.getAttribute("src"))!;
  const served = await page.request.get(link);
  expect(served.headers()["cache-control"]).toBe("no-store");
  expect(await served.body()).toEqual(Buffer.from(SCREENSHOT, "base64"));
  expect((await signedOut.get(link)).status()).toBe(401);

  writeFileSync(turnMayEnd, "");
  await expect(status).toHaveText("idle", { timeout: 60_000 });
  expect((await page.request.get(link)).status()).toBe(404);
  await page.reload();
  await card.locator("summary").click();
  await expect(card.getByText("The screenshot was deleted when the turn ended.")).toBeVisible();
  await expect(card.locator("img")).toHaveCount(0);
});
