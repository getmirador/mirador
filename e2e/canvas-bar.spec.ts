import { cpSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { addWorkspace, callCanvasTool, chooseOtherCanvasTab, findOnPageEntryText, otherCanvasTabs, otherCanvasTabsMenu, signIn, startConversation } from "./helpers.ts";
import { barState, canvasBar as bar, historyArrowShows, moveDividerBy } from "./canvas-bar.ts";
import { TestHost } from "./test-host.ts";

const host = new TestHost();

/** The board test plugin, whose steps show in the tab beside the canvas, as a checklist does. */
test.beforeAll(async () => {
  cpSync(join(import.meta.dirname, "..", "tests", "fixtures", "canvas-plugins", "board"), join(host.dataDir, "plugins", "board"), { recursive: true });
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

const more = (page: Page) => bar(page).getByRole("button", { name: "More" });
const moreMenu = (page: Page) => page.getByRole("menu", { name: "More of the canvas bar" });

async function chooseFromMore(page: Page, entry: string) {
  await more(page).click();
  await moreMenu(page).getByRole("menuitem", { name: entry }).or(moreMenu(page).getByRole("menuitemcheckbox", { name: entry })).click();
}

test("the canvas bar holds what the canvas shows as tabs and what is done with a page in More, and folds into More as its pane narrows", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const conversationId = await startConversation(page);
  await callCanvasTool(host, conversationId, "track_steps", { title: "Release", steps: ["Run the tests"] });
  await callCanvasTool(host, conversationId, "show", { title: "Sales by region, quarter by quarter", html: "<p>A chart</p>" });
  await expect(bar(page).locator(".canvas-title")).toHaveText("Sales by region, quarter by quarter");
  const pageTab = bar(page).locator(".page-tab");
  const changesTab = bar(page).getByRole("button", { name: "Changes", exact: true });

  await test.step("with room, the arrows, the tabs and Point and ask show, and More holds the page's actions", async () => {
    await moveDividerBy(page, -2 * 80);
    await expect.poll(async () => await barState(page)).toMatchObject({ fold: 0, fits: true });
    expect(await bar(page).locator("button:visible").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label") ?? button.textContent))).toEqual([
      "Move canvas",
      "Older",
      "Newer",
      "Sales by region, quarter by quarter · History (1)",
      "Changes",
      "Checklist 0/1",
      "Point and ask",
      "More",
      "Move canvas to its own window",
      "Fullscreen canvas",
      "Hide",
    ]);
    await more(page).click();
    await expect(moreMenu(page).locator("button")).toHaveText([
      await findOnPageEntryText(page),
      "Copy as image",
      "Copy HTML",
      "Ask agent for Markdown",
      "Ask agent to save Markdown file",
      "Download",
      "Save to project…",
      "Save image to project…",
      "Share page…",
      "Clear the canvas",
    ]);
    await page.keyboard.press("Escape");
  });

  await test.step("the page's tab opens the history, and brings the page back from another tab", async () => {
    await expect(pageTab).toHaveAttribute("aria-pressed", "true");
    await pageTab.click();
    await expect(page.locator(".canvas-history")).toBeVisible();
    await pageTab.click();
    await expect(page.locator(".canvas-history")).toHaveCount(0);

    await changesTab.click();
    await expect(changesTab).toHaveAttribute("aria-pressed", "true");
    await expect(pageTab).toHaveAttribute("aria-pressed", "false");
    await expect(pageTab).toContainText("Sales by region, quarter by quarter");
    await expect(bar(page).getByRole("button", { name: "Point and ask" })).toHaveCount(0);
    await pageTab.click();
    await expect(pageTab).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".canvas-history")).toHaveCount(0);
    await expect(bar(page).locator(".canvas-title")).toHaveText("Sales by region, quarter by quarter");
  });

  await test.step("narrowing the pane a little folds the pop-out button into More first, while Point and ask stays on the bar", async () => {
    await expect.poll(async () => (await barState(page)).fold).toBe(0);
    for (let step = 0; step < 40 && (await barState(page)).fold === 0; step++) await moveDividerBy(page, 10);
    expect(await barState(page)).toMatchObject({ fold: 1, fits: true });
    await expect(bar(page).getByRole("button", { name: "Point and ask" })).toBeVisible();
    await expect(bar(page).locator(".canvas-popout")).toBeHidden();
    await more(page).click();
    await expect(moreMenu(page).getByRole("menuitem", { name: "Move canvas to its own window" })).toBeVisible();
    await page.keyboard.press("Escape");
  });

  const seen: Awaited<ReturnType<typeof barState>>[] = [];
  await test.step("narrowing the pane down to its least width folds the pop-out button first, then Point and ask, then the arrows and the tabs, and the bar always fits", async () => {
    for (let step = 0; step < 14; step++) {
      await moveDividerBy(page, 80);
      seen.push(await barState(page));
    }
    expect(seen.filter(({ fits }) => !fits), JSON.stringify(seen)).toEqual([]);
    expect(seen.map(({ fold }) => fold)).toEqual([...seen.map(({ fold }) => fold)].sort());
    expect(seen.map(({ fold }) => fold)).toEqual(expect.arrayContaining([2, 4]));
    expect(seen.at(-1)!.width, "the pane went down to its least width").toBeLessThanOrEqual(260);
    expect(seen.at(-1)!.fold).toBe(4);
    await expect(more(page)).toBeVisible();
    await expect(pageTab).toBeVisible();
    expect(await historyArrowShows(page), "the page's tab still shows it opens the history").toBe(true);
    await expect(bar(page).locator(".canvas-hide")).toBeVisible();
  });

  await test.step("the menus hold every folded button, and they work from there", async () => {
    await expect(otherCanvasTabs(page)).toHaveText("+2");
    await otherCanvasTabs(page).click();
    await expect(otherCanvasTabsMenu(page).locator("button")).toHaveText(["Changes", "Checklist 0/1"]);
    await page.keyboard.press("Escape");
    await more(page).click();
    await expect(moreMenu(page).locator("button")).toHaveText([
      "Point and ask",
      await findOnPageEntryText(page),
      "Copy as image",
      "Copy HTML",
      "Ask agent for Markdown",
      "Ask agent to save Markdown file",
      "Download",
      "Save to project…",
      "Save image to project…",
      "Share page…",
      "Older",
      "Newer",
      "Move canvas to its own window",
      "Clear the canvas",
    ]);
    await page.keyboard.press("Escape");
    await expect(moreMenu(page)).toHaveCount(0);

    await chooseFromMore(page, "Copy HTML");
    await expect(page.locator(".page-export-status")).toHaveText("Copied the HTML");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("<title>Sales by region, quarter by quarter</title>");

    await chooseFromMore(page, "Save to project…");
    await expect(page.locator(".page-save").getByLabel("Save in the project as")).toHaveValue("docs/sales-by-region-quarter-by-quarter.html");
    await page.keyboard.press("Escape");
    await expect(page.locator(".page-save")).toHaveCount(0);

    await chooseFromMore(page, "Point and ask");
    await more(page).click();
    await expect(moreMenu(page).getByRole("menuitemcheckbox", { name: "Point and ask" })).toHaveAttribute("aria-checked", "true");
    await moreMenu(page).getByRole("menuitemcheckbox", { name: "Point and ask" }).click();
    await more(page).click();
    await expect(moreMenu(page).getByRole("menuitemcheckbox", { name: "Point and ask" })).toHaveAttribute("aria-checked", "false");
    await page.keyboard.press("Escape");

    await chooseOtherCanvasTab(page, "Checklist 0/1");
    await expect(bar(page).locator(".canvas-title")).toHaveText("Release");
    await expect(pageTab).toHaveAttribute("aria-pressed", "false");
    await otherCanvasTabs(page).click();
    await expect(otherCanvasTabsMenu(page).getByRole("menuitemcheckbox", { name: "Checklist 0/1" })).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await more(page).click();
    await expect(moreMenu(page).getByRole("menuitem", { name: "Dismiss" }), "with no room for the bar's Dismiss button, More holds it").toBeVisible();
    await page.keyboard.press("Escape");
    expect(await barState(page)).toMatchObject({ fold: 4, fits: true });
  });

  await test.step("with the checklist folded, the agent's tick flashes the menu that holds it", async () => {
    await chooseOtherCanvasTab(page, "Checklist 0/1");
    await callCanvasTool(host, conversationId, "finish_step", {});
    await expect(otherCanvasTabs(page)).toHaveClass(/agent-edited/);
  });

  await test.step("a waiting question's note shrinks to fit the narrowest bar too", async () => {
    void callCanvasTool(host, conversationId, "ask", { question: "Which chart should come next, the one by month or the one by product line?", options: [{ label: "By month" }, { label: "By product" }] }).catch(() => {});
    await expect(bar(page).locator(".canvas-outcome")).toHaveText("needs your answer");
    expect(await barState(page)).toMatchObject({ fold: 4, fits: true });
  });

  await test.step("widening the pane again unfolds them", async () => {
    await moveDividerBy(page, -14 * 80);
    await expect.poll(async () => (await barState(page)).fold).toBe(0);
    await expect(bar(page).locator(".checklist-toggle")).toHaveText("Checklist 1/1");
  });
});
