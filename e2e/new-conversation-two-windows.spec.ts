import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { addWorkspace, createProfile, signIn } from "./helpers.ts";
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

const createdFor = (page: Page) => {
  const created: string[] = [];
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      if (!payload.includes('"conversation.created"')) return;
      const message = JSON.parse(payload.toString()) as { type: string; conversationId: string };
      if (message.type === "conversation.created") created.push(message.conversationId);
    }),
  );
  return created;
};
const conversationOpenOn = (page: Page) => page.url().match(/#\/c\/(.+)$/)?.[1];

test("two windows that start a conversation at the same moment each open their own", async ({ page, context }) => {
  const createdForFirst = createdFor(page);
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, "fake", "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "fake · opencode" });

  const second = await context.newPage();
  const createdForSecond = createdFor(second);
  await second.goto(host.origin);
  const newConversationOn = (window: Page) => window.getByRole("button", { name: "+ New conversation" });
  await expect(newConversationOn(second)).toBeVisible();

  for (const round of [1, 2, 3]) {
    await Promise.all([newConversationOn(page).click(), newConversationOn(second).click()]);
    await expect.poll(() => [createdForFirst.length, createdForSecond.length]).toEqual([round, round]);
    await expect.poll(() => conversationOpenOn(page)).toBe(createdForFirst.at(-1));
    await expect.poll(() => conversationOpenOn(second)).toBe(createdForSecond.at(-1));
    expect(createdForFirst.at(-1)).not.toBe(createdForSecond.at(-1));
  }
});
