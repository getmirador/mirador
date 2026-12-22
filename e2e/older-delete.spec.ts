import { expect, test } from "@playwright/test";
import { addWorkspace, signIn, startConversation } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

const host = new TestHost();

test.beforeAll(async () => {
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});


test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const seen: string[] = ((window as unknown as { seen: string[] }).seen = []);
    const named = (target: EventTarget | null) => (target instanceof Element ? `${target.tagName}.${target.className}`.slice(0, 60) : String(target));
    for (const kind of ["keydown", "keypress", "keyup", "click", "focusin", "focusout", "blur", "focus"])
      window.addEventListener(kind, (event) => seen.push(`${Math.round(event.timeStamp)} ${kind} ${(event as KeyboardEvent).key ?? ""} ${named(event.target)} active=${named(document.activeElement)} prevented=${event.defaultPrevented}`), true);
  });
});
test.afterEach(async ({ page }, info) => {
  if (info.status === info.expectedStatus) return;
  console.log("LAB " + (await page.evaluate(() => [...(window as unknown as { seen: string[] }).seen.slice(-40), `now active=${document.activeElement?.className} prompts=${[...document.querySelectorAll("[role=alertdialog]")].map((each) => each.getAttribute("aria-label") + "|" + each.textContent).join(";")} older=${document.querySelector(".older-group")?.outerHTML}`].join("\nLAB "))));
});

const DAY_MS = 24 * 60 * 60 * 1000;

test("the Older line's trash asks with a list of every conversation under it, then deletes them, the open one too", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const kept = await startConversation(page);
  const first = await startConversation(page);
  const second = await startConversation(page);
  const row = (conversationId: string) => page.locator(`.workspace li[data-reorder-id="${conversationId}"]`);
  const older = page.locator(".workspace .older-group");
  const deleteOlder = older.getByRole("button", { name: "Delete older conversations…" });
  const prompt = page.getByRole("alertdialog", { name: /^Delete the 2 older conversations in / });

  await test.step("a week on, all but a favourite fold under Older, and its trash shows while the pointer is on its line", async () => {
    await row(kept).hover();
    await row(kept).getByRole("button", { name: "Add to favourites" }).click();
    await page.clock.setFixedTime(Date.now() + 8 * DAY_MS);
    await row(first).click();
    await expect(older.getByRole("button", { name: /^Older/ })).toHaveText("Older · 2");
    // The Older line may fold in right under the pointer, which clicked the first conversation's line.
    await page.mouse.move(0, 0);
    await expect(deleteOlder).toBeHidden();
    await older.locator(".older-heading").hover();
    await expect(deleteOlder).toBeVisible();
    await expect(deleteOlder).toHaveText("");
    await expect(deleteOlder).not.toHaveClass(/danger|armed/);
  });

  await test.step("it asks listing them with bullets, and Escape deletes nothing and gives the focus back to the Older line", async () => {
    await deleteOlder.click();
    await expect(prompt).toBeVisible();
    await expect(prompt.locator("li")).toHaveCount(2);
    const listed = prompt.getByRole("listitem").first();
    await expect(listed).toHaveCSS("list-style-type", "disc");
    await expect(listed).toHaveCSS("overflow-x", "visible");
    await expect(listed.locator("span")).toHaveCSS("text-overflow", "ellipsis");
    await expect(prompt.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(prompt).toHaveCount(0);
    await expect(older.getByRole("button", { name: /^Older/ })).toHaveText("Older · 2");
    await expect(older.getByRole("button", { name: /^Older/ })).toBeFocused();
  });

  await test.step("Tab reaches the trash, and confirming deletes them, on the host too", async () => {
    // Off the Older line, so only the focus keeps its trash shown.
    await page.mouse.move(0, 0);
    await page.keyboard.press("Tab");
    await expect(deleteOlder).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(prompt).toBeVisible();
    await prompt.getByRole("button", { name: "Delete 2 conversations" }).click();
    await expect(prompt).toHaveCount(0);
    await expect(older).toHaveCount(0);
    await expect(row(first)).toHaveCount(0);
    await expect(row(second)).toHaveCount(0);
    await expect(page).not.toHaveURL(new RegExp(`#/c/${first}$`));
    await expect(row(kept)).toBeVisible();
    await page.reload();
    await expect(row(kept)).toBeVisible();
    await expect(page.locator(".workspace li")).toHaveCount(1);
  });
});
