import type { Page } from "@playwright/test";

export const canvasBar = (page: Page) => page.locator(".canvas-header:visible");

/** Whether every button shows inside the bar, Hide at its end included, and how much of it folded into More, once the bar has refolded for its width. */
export const barState = (page: Page) =>
  canvasBar(page).evaluate(async (element: HTMLElement) => {
    await new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted)));
    const hide = element.querySelector(".canvas-hide")!.getBoundingClientRect();
    const fits = element.scrollWidth <= element.clientWidth && hide.right <= element.getBoundingClientRect().right;
    return { width: element.clientWidth, fold: Number(element.dataset.fold), fits };
  });

/** Moves the divider between the chat and the canvas, which narrows the canvas pane as it moves right. */
export async function moveDividerBy(page: Page, deltaX: number) {
  const box = (await page.getByRole("separator", { name: "Resize the left and right panes" }).boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + deltaX, y, { steps: 10 });
  await page.mouse.up();
}

export const historyArrowShows = (page: Page) =>
  canvasBar(page).evaluate((element) => {
    const arrow = element.querySelector(".page-tab-history")!.getBoundingClientRect();
    const tab = element.querySelector(".page-tab")!.getBoundingClientRect();
    return arrow.width > 0 && arrow.left >= tab.left && arrow.right <= tab.right;
  });
