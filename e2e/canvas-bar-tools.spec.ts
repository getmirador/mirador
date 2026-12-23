import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { barState, canvasBar as bar, historyArrowShows, moveDividerBy } from "./canvas-bar.ts";
import { addWorkspace, callCanvasTool, chooseOtherCanvasTab, otherCanvasTabs, otherCanvasTabsMenu, signIn, startConversation } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

const host = new TestHost();

const TOOLS = ["Atlas", "Ledger", "Pipeline", "Notebook", "Weather"];

function installTool(title: string) {
  const folder = join(host.dataDir, "plugins", title.toLowerCase());
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name: title.toLowerCase(), title, version: "1.0.0", api: 34, canvas: { host: "host.ts", view: "view.js" } }));
  writeFileSync(
    join(folder, "host.ts"),
    `export default { items: {}, tools: {}, workspaceTab: { title: ${JSON.stringify(title)}, state: () => ({}) } };\n`,
  );
  writeFileSync(join(folder, "view.js"), `window.mirador.onState(() => { document.body.textContent = ${JSON.stringify(`${title} is open`)}; });\n`);
}

test.beforeAll(async () => {
  TOOLS.forEach(installTool);
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

test("tools that don't fit on the canvas bar go one by one into the +N menu, the open one stays, and the page's tab keeps its history arrow", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const conversationId = await startConversation(page);
  await callCanvasTool(host, conversationId, "show", { title: "Sales by region, quarter by quarter", html: "<p>A chart</p>" });
  const tools = bar(page).locator(".workspace-tab-toggle:visible");
  const lastTool = [...TOOLS].sort().at(-1)!;
  await moveDividerBy(page, -4 * 80);
  await expect(tools).toHaveCount(TOOLS.length);
  await expect(otherCanvasTabs(page)).toBeHidden();
  const inOrder = await tools.allTextContents();
  await tools.filter({ hasText: lastTool }).click();
  await expect(tools.filter({ hasText: lastTool })).toHaveAttribute("aria-pressed", "true");

  const shownCounts: number[] = [];
  await test.step("narrowing folds the closed tools from the last", async () => {
    for (let step = 0; step < 40 && (await barState(page)).fold < 4; step++) {
      const { fold, fits } = await barState(page);
      const shown = await tools.allTextContents();
      expect(fits, `fits with ${shown.join(", ")}`).toBe(true);
      expect(await historyArrowShows(page)).toBe(true);
      expect(shown).toContain(lastTool);
      const closedShown = shown.filter((title) => title !== lastTool);
      expect(closedShown).toEqual(inOrder.filter((title) => title !== lastTool).slice(0, closedShown.length));
      if (fold < 3 && shown.length < TOOLS.length) await expect(otherCanvasTabs(page)).toHaveText(`+${TOOLS.length - shown.length}`);
      shownCounts.push(shown.length);
      await moveDividerBy(page, 40);
    }
    expect(new Set(shownCounts).size, `tools shown while narrowing: ${shownCounts}`).toBeGreaterThanOrEqual(4);
  });

  await test.step("at the least width the menu holds the open tool too, and opens another", async () => {
    await moveDividerBy(page, 14 * 80);
    expect(await barState(page)).toMatchObject({ fold: 4, fits: true });
    await expect(tools).toHaveCount(0);
    await expect(otherCanvasTabs(page)).toHaveClass(/current/);
    await chooseOtherCanvasTab(page, inOrder[0]!);
    await expect(page.frameLocator(".canvas-frame.plugin:visible iframe").locator("body")).toHaveText(`${inOrder[0]} is open`);
    expect(await historyArrowShows(page)).toBe(true);
  });

  await test.step("the menu stays inside the window", async () => {
    await otherCanvasTabs(page).click();
    await expect(otherCanvasTabsMenu(page)).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
  });

  await test.step("widening brings the tools back", async () => {
    await moveDividerBy(page, -18 * 80);
    await expect(tools).toHaveText(inOrder);
    await expect(otherCanvasTabs(page)).toBeHidden();
  });
});
