import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { addWorkspace, primaryModifier, reloadFromRestartedHost, signIn, startConversation } from "./helpers.ts";
import type { Demo, DemoConversation } from "./seed-demo.ts";
import { TestHost } from "./test-host.ts";

const host = new TestHost();

test.beforeAll(async () => {
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

const named = (id: string, title: string, rest: Partial<DemoConversation> = {}): DemoConversation => ({ id, title, minutesAgo: 1, events: [], ...rest });

/** Written while the host is stopped, as an agent's task and a turn nobody saw end can't be made from the page. */
async function seedWhileStopped(page: Page, conversations: DemoConversation[]) {
  await host.stop();
  const demo: Demo = { workspaceColors: {}, sidebar: [], conversations };
  execFileSync("bun", [join(import.meta.dirname, "seed-demo.ts"), join(host.dataDir, "state.sqlite"), JSON.stringify(demo)]);
  await host.start();
  await reloadFromRestartedHost(page);
}

test("the palette lists what waits, the recent conversations and the actions under headings, and tasks agents started only when searched", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const review = await startConversation(page);
  const audit = await startConversation(page);
  const login = await startConversation(page);
  const plan = await startConversation(page);
  await seedWhileStopped(page, [
    named(review, "Review the settings page"),
    named(audit, "Audit the changelog", { startedBy: { conversationId: review, plugin: "seeded" } }),
    named(login, "Fix the login bug", { unseenTurnEnd: "finished" }),
    named(plan, "Plan the release"),
  ]);
  await page.locator(`.workspace li[data-reorder-id="${review}"]`).click();
  await expect(page.locator(".chat-header:visible h2")).toHaveText("Review the settings page");

  const primary = await primaryModifier(page);
  const palette = page.getByRole("dialog", { name: "Palette" });
  const search = page.getByLabel("Search conversations and actions");
  const headings = palette.locator(".palette-heading");
  const under = (heading: string) => palette.getByRole("group", { name: heading, exact: true }).getByRole("option");
  const openPalette = () => page.keyboard.press(`${primary}+KeyK`);

  await test.step("an empty box lists what waits, then the recent ones with the open one last, then actions", async () => {
    await openPalette();
    await expect(headings).toHaveText(["Waiting for you", "Recent", "Actions"]);
    await expect(under("Waiting for you")).toHaveText([/Fix the login bug.*project · /]);
    await expect(under("Waiting for you").locator(".dot")).toHaveClass(/tone-done/);
    await expect(under("Recent")).toHaveText([/Plan the release.*project · (this minute|.+ ago)/, /Review the settings page/]);
    await expect(palette.getByRole("option", { name: /Audit the changelog/ })).toHaveCount(0);
  });

  await test.step("the arrows go from one section to the next, past the heading", async () => {
    await search.press("ArrowDown");
    await expect(under("Recent").first()).toHaveAttribute("aria-selected", "true");
    await search.press("ArrowUp");
    await expect(under("Waiting for you")).toHaveAttribute("aria-selected", "true");
    await search.press("Escape");
    await expect(palette).toHaveCount(0);
  });

  await test.step("the highlight scrolls into view, and pointing at a row of the scrolled list keeps that row highlighted", async () => {
    await openPalette();
    for (let press = 0; press < 40; press++) await search.press("ArrowDown");
    const highlighted = palette.getByRole("option", { selected: true });
    await expect(highlighted).toBeInViewport();
    const list = (await palette.getByRole("listbox").boundingBox())!;
    const nearTheTop = { x: list.x + 40, y: list.y + 10 };
    const pointedAt = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)!.closest('[role="option"]')!.textContent!, nearTheTop);
    for (const nudge of [0, 4, 8, 12]) await page.mouse.move(nearTheTop.x + nudge, nearTheTop.y);
    await expect(highlighted).toHaveText(pointedAt);
    await search.press("Escape");
  });

  await test.step("an action comes ahead of the conversations whose titles hold the same word, the open one included", async () => {
    await openPalette();
    await search.fill("settings");
    await expect(headings).toHaveText(["Actions", "Recent"]);
    await search.press("Enter");
    const settings = page.getByRole("dialog", { name: "Settings" });
    await expect(settings).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
  });

  await test.step("letters left out of a word still find it, and a task an agent started is found under its heading", async () => {
    await openPalette();
    await search.fill("lgn");
    await expect(under("Waiting for you")).toHaveText([/Fix the login bug/]);
    await search.fill("changelog");
    await expect(headings).toHaveText(["Tasks agents started"]);
    await expect(under("Tasks agents started")).toHaveText([/Audit the changelog/]);
    await search.press("Enter");
    await expect(page).toHaveURL(new RegExp(`#/c/${audit}$`));
  });
});
