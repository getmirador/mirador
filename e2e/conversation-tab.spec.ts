import { cpSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { addWorkspace, createProfile, signIn, untilFramePainted } from "./helpers.ts";
import { TestHost, writeBunProgram } from "./test-host.ts";

const host = new TestHost({ fakePrograms: true });
const profileName = "notebook";

test.beforeAll(async () => {
  cpSync(join(import.meta.dirname, "..", "tests", "fixtures", "conversation-tab-plugins", "notebook"), join(host.dataDir, "plugins", "notebook"), { recursive: true });
  writeBunProgram(host.fakeProgramsDir, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"));
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

const tabFrame = ".canvas-panel:visible .canvas-frame.workspace-tab iframe";
const tabView = (page: Page) => page.frameLocator(tabFrame);
const tabToggle = (page: Page) => page.locator(".canvas-panel:visible .workspace-tab-toggle", { hasText: "Notebook" });
const openTab = (page: Page) => tabToggle(page).click();

async function startConversation(page: Page) {
  const previousUrl = page.url();
  await page.getByRole("button", { name: "+ New conversation" }).click();
  await expect(page).not.toHaveURL(previousUrl);
  return page.url();
}

async function write(page: Page, line: string) {
  await untilFramePainted(page, page.locator(tabFrame));
  await tabView(page).getByLabel("Line").fill(line);
  await tabView(page).getByRole("button", { name: "Write" }).click();
}

const showsLines = (page: Page, lines: string) => expect(tabView(page).locator("#lines")).toHaveText(lines);

test("a plugin's tab keeps what the user does in it apart for each conversation of the workspace", async ({ page, context }) => {
  const subscriptions: string[] = [];
  page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => void (String(payload).includes('"plugin-tab.subscribe"') && subscriptions.push(String(payload)))));
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, profileName, "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: `${profileName} · opencode` });

  await page.reload();
  await expect(page.getByRole("button", { name: "+ New conversation" })).toBeVisible();

  const first = await startConversation(page);
  await openTab(page);
  await showsLines(page, "Nothing written");
  await expect(tabToggle(page)).toHaveAttribute("data-hint", /the workspace's other conversations have their own/);
  await write(page, "milk");
  await showsLines(page, "milk");

  await test.step("another conversation of the workspace starts with a tab of its own", async () => {
    await startConversation(page);
    await openTab(page);
    await showsLines(page, "Nothing written");
    await write(page, "eggs");
    await showsLines(page, "eggs");
  });

  await test.step("going back shows the first conversation's, with what another page wrote there meanwhile", async () => {
    const otherPage = await context.newPage();
    await otherPage.goto(first);
    await openTab(otherPage);
    await showsLines(otherPage, "milk");
    await write(otherPage, "bread");
    await showsLines(otherPage, "milk, bread");
    await showsLines(page, "eggs");
    await page.goto(first);
    await showsLines(page, "milk, bread");
  });

  await test.step("the workspace's state from before its conversations had their own is never asked for", () => {
    expect(subscriptions.filter((payload) => !payload.includes('"conversationId"'))).toEqual([]);
    expect(subscriptions.length).toBeGreaterThan(0);
  });
});
