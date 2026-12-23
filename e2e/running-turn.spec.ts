import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { addWorkspace, createProfile, sendMessage, signIn, waitForTurnToEnd } from "./helpers.ts";
import { TestHost, writeBunProgram } from "./test-host.ts";

const host = new TestHost({ fakePrograms: true });
const toolDone = join(host.root, "tool-done");

test.beforeAll(async () => {
  writeBunProgram(host.fakeProgramsDir, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"), { FAKE_ACP_PROMPTS: join(host.root, "prompts") });
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

test("a running turn says how long it has worked and the step it is at, also after a reload", async ({ page }) => {
  const beginningsSentWhileRunning: unknown[] = [];
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      const message = JSON.parse(String(payload));
      if (message.type === "conversation.upserted" && message.conversation.status === "running") beginningsSentWhileRunning.push(message.conversation.turnBegunAt);
    }),
  );
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, "fake", "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "fake · opencode" });
  await page.getByRole("button", { name: "+ New conversation" }).click();
  await sendMessage(page, `TOOL UNTIL ${toolDone}`);

  const working = page.locator(".timeline:visible .working");
  const secondsWorked = async () => Number(/(\d+) s ·/.exec((await working.textContent()) ?? "")?.[1] ?? 0);
  await expect(working).toHaveText(/^Working…\d+ s · step 1: \S/);
  await expect.poll(secondsWorked).toBeGreaterThanOrEqual(3);
  const beforeReload = await secondsWorked();
  expect(beginningsSentWhileRunning.at(-1), "the host says when the turn began").toEqual(expect.any(Number));

  await page.reload();
  await expect(working).toHaveText(/^Working…\d+ s · step 1: \S/);
  expect(await secondsWorked()).toBeGreaterThanOrEqual(beforeReload);

  writeFileSync(toolDone, "");
  await waitForTurnToEnd(page);
  await expect(working).toHaveCount(0);
});
