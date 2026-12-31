import { readFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { SettingsFile } from "../shared/settings-file.ts";
import { addWorkspace, callCanvasTool, openSettings, signIn, startConversation } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

// Chrome 159 on macOS never finishes a download, so the specs that save one run in Playwright's Chromium.
test.use({ channel: "" });

const host = new TestHost();

test.beforeAll(() => host.start());
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

const isMacPage = (page: Page) => page.evaluate(() => navigator.userAgent.includes("Mac"));
const shortcutRow = (settings: Locator, label: string) => settings.locator(".shortcut-row").filter({ has: settings.page().locator(".shortcut-row-label", { hasText: new RegExp(`^${label}$`) }) });

async function closeSettings(page: Page, settings: Locator) {
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
}

test("rebinding a shortcut updates dispatch, button hints, shortcut help, and survives reload", async ({ page }) => {
  await signIn(page, host);
  const mac = await isMacPage(page);
  const primary = mac ? "Meta" : "Control";
  const altLabel = mac ? "⌥" : "Alt+";

  await addWorkspace(page, host.projectDir);
  const conversationId = await startConversation(page);
  await callCanvasTool(host, conversationId, "show", { title: "Canvas", html: "<p>shown</p>" });
  await expect(page.locator(".canvas-panel:visible")).toHaveCount(1);

  // Open ? help and jump to Settings › Shortcuts via "Customize in Settings"
  await page.locator(".sidebar h1").click();
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help).toBeVisible();
  await help.getByRole("button", { name: "Customize in Settings" }).click();
  await expect(help).toHaveCount(0);

  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings).toBeVisible();
  await expect(settings.getByRole("tab", { name: "Shortcuts" })).toHaveAttribute("aria-selected", "true");
  await expect(settings.getByRole("button", { name: "Export", exact: true })).toBeDisabled();

  const canvasRow = shortcutRow(settings, "Show or hide canvas");
  const canvasKey = canvasRow.locator(".shortcut-key-button");
  await expect(canvasKey).toHaveText(mac ? "⌘\\" : "Ctrl+\\");
  await expect(canvasRow).not.toHaveAttribute("data-hint", /.+/);

  // Settings search finds shortcut rows by label
  const search = settings.getByRole("searchbox", { name: "Search settings" });
  await search.fill("Show or hide canvas");
  await expect(settings.locator(".settings-search-results .shortcut-row:visible")).toHaveCount(1);
  await search.fill("");
  await expect(settings.getByRole("tab", { name: "Shortcuts" })).toHaveAttribute("aria-selected", "true");

  // Esc cancels recording without closing Settings
  await canvasKey.click();
  await expect(canvasKey).toHaveText("Press keys…");
  await page.keyboard.press("Escape");
  await expect(canvasKey).toHaveText(mac ? "⌘\\" : "Ctrl+\\");
  await expect(settings).toBeVisible();

  // Bare typing key is rejected with an inline error while recording continues
  await canvasKey.click();
  await page.keyboard.press("KeyA");
  await expect(canvasRow.getByRole("alert")).toContainText("Include a modifier key");
  await expect(canvasKey).toHaveText("Press keys…");

  // Rebind to Alt+G
  await page.keyboard.press("Alt+KeyG");
  await expect(canvasKey).toHaveText(`${altLabel}G`);
  await expect(canvasRow.getByRole("button", { name: "Reset" })).toBeVisible();
  await expect(settings.getByRole("button", { name: "Export", exact: true })).toBeEnabled();
  await closeSettings(page, settings);

  // Button hint reflects the new key
  const toggleCanvas = page.locator(".chat-header:visible .toggle-canvas");
  await expect(toggleCanvas).toHaveAttribute("data-shortcut", `${altLabel}G`);

  // Old shortcut no longer toggles; new shortcut toggles closed and open
  await page.keyboard.press(`${primary}+Backslash`);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator(".canvas-panel:visible")).toHaveCount(1);

  await page.keyboard.press("Alt+KeyG");
  await expect(page.locator(".canvas-panel:visible")).toHaveCount(0);
  await page.keyboard.press("Alt+KeyG");
  await expect(page.locator(".canvas-panel:visible")).toHaveCount(1);

  // ? shortcut help shows the new key
  await page.locator(".sidebar h1").click();
  await page.keyboard.press("?");
  const helpAfter = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(helpAfter.getByRole("row").filter({ hasText: "Show / hide the canvas" }).locator("kbd")).toHaveText(`${altLabel}G`);
  await page.keyboard.press("Escape");

  // Survives reload
  await page.reload();
  await expect(page.locator(".chat-header:visible .toggle-canvas")).toHaveAttribute("data-shortcut", `${altLabel}G`);
  await expect(page.locator(".canvas-panel:visible")).toHaveCount(1);
  await page.keyboard.press("Alt+KeyG");
  await expect(page.locator(".canvas-panel:visible")).toHaveCount(0);
});

test("conflicts offer Replace, Clear unbinds, and Reset restores defaults", async ({ page }) => {
  await signIn(page, host);
  const mac = await isMacPage(page);
  const altLabel = mac ? "⌥" : "Alt+";

  const settings = await openSettings(page, "Shortcuts");
  const canvasRow = shortcutRow(settings, "Show or hide canvas");
  const sidebarRow = shortcutRow(settings, "Show or hide sidebar");

  await canvasRow.locator(".shortcut-key-button").click();
  await page.keyboard.press("Alt+KeyG");
  await expect(canvasRow.locator(".shortcut-key-button")).toHaveText(`${altLabel}G`);

  // Binding sidebar to the same key triggers conflict resolution
  await sidebarRow.locator(".shortcut-key-button").click();
  await page.keyboard.press("Alt+KeyG");
  const conflict = sidebarRow.locator(".shortcut-conflict");
  await expect(conflict).toContainText("Already used by: Show or hide canvas.");
  await conflict.getByRole("button", { name: "Replace" }).click();

  await expect(sidebarRow.locator(".shortcut-key-button")).toHaveText(`${altLabel}G`);
  await expect(canvasRow.locator(".shortcut-key-button")).toHaveText("Not set");

  // Clear sidebar shortcut too
  await sidebarRow.getByRole("button", { name: "Clear" }).click();
  await expect(sidebarRow.locator(".shortcut-key-button")).toHaveText("Not set");

  // Close and verify the unbound sidebar toggle has no data-shortcut
  await closeSettings(page, settings);
  await expect(page.locator(".layout-toggles:visible .toggle-sidebar")).not.toHaveAttribute("data-shortcut", /.+/);

  // Re-open, change Conversation 1–9 modifier, then Reset all
  const reopened = await openSettings(page, "Shortcuts");
  const numberedSelect = reopened.getByLabel("Conversation 1–9", { exact: true });
  await numberedSelect.selectOption("off");
  await expect(numberedSelect).toHaveValue("off");

  await reopened.getByRole("button", { name: "Reset all to defaults" }).click();
  await expect(shortcutRow(reopened, "Show or hide canvas").locator(".shortcut-key-button")).toHaveText(mac ? "⌘\\" : "Ctrl+\\");
  await expect(shortcutRow(reopened, "Show or hide sidebar").locator(".shortcut-key-button")).toHaveText(mac ? "⌘⇧S" : "Ctrl+Shift+S");
  await expect(numberedSelect).not.toHaveValue("off");
  await expect(reopened.getByRole("button", { name: "Reset all to defaults" })).toHaveCount(0);
});

test("custom shortcuts export and import both from Shortcuts and from Settings Export and import", async ({ page }) => {
  await signIn(page, host);
  const mac = await isMacPage(page);
  const platform = mac ? "mac" : "other";
  const otherPlatform = mac ? "other" : "mac";
  const altLabel = mac ? "⌥" : "Alt+";

  // Customize two shortcuts
  const settings = await openSettings(page, "Shortcuts");
  await shortcutRow(settings, "Show or hide canvas").locator(".shortcut-key-button").click();
  await page.keyboard.press("Alt+KeyG");
  await shortcutRow(settings, "Open palette").locator(".shortcut-key-button").click();
  await page.keyboard.press("Alt+KeyP");

  // 1. Export directly from Settings › Shortcuts
  const downloadingShortcuts = page.waitForEvent("download");
  await settings.getByRole("button", { name: "Export", exact: true }).click();
  const shortcutsDownload = await downloadingShortcuts;
  expect(shortcutsDownload.suggestedFilename()).toMatch(/^mirador-shortcuts-\d{4}-\d{2}-\d{2}\.json$/);
  const shortcutsFileText = readFileSync(await shortcutsDownload.path(), "utf8");
  const shortcutsFile: SettingsFile = JSON.parse(shortcutsFileText);
  expect(shortcutsFile.schemaVersion).toBe(1);
  expect(shortcutsFile.shortcuts?.[platform]?.bindings?.["toggle-canvas"]).toMatchObject({ code: "KeyG", alt: true });
  expect(shortcutsFile.shortcuts?.[platform]?.bindings?.palette).toMatchObject({ code: "KeyP", alt: true });

  // Reset all, then import back directly on Settings › Shortcuts
  await settings.getByRole("button", { name: "Reset all to defaults" }).click();
  await expect(shortcutRow(settings, "Show or hide canvas").locator(".shortcut-key-button")).toHaveText(mac ? "⌘\\" : "Ctrl+\\");

  await settings.locator('.shortcut-toolbar input[type="file"]').setInputFiles({
    name: "mirador-shortcuts.json",
    mimeType: "application/json",
    buffer: Buffer.from(shortcutsFileText),
  });
  await expect(settings.getByRole("status")).toContainText("Imported 2 custom shortcuts.");
  await expect(shortcutRow(settings, "Show or hide canvas").locator(".shortcut-key-button")).toHaveText(`${altLabel}G`);
  await expect(shortcutRow(settings, "Open palette").locator(".shortcut-key-button")).toHaveText(`${altLabel}P`);

  // Importing a file for the other OS reports a clear error without overwriting
  await settings.locator('.shortcut-toolbar input[type="file"]').setInputFiles({
    name: "other-os.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ schemaVersion: 1, shortcuts: { [otherPlatform]: { bindings: { palette: { code: "KeyM", alt: true } } } } })),
  });
  await expect(settings.locator(".shortcut-error")).toContainText(mac ? "Linux / Windows" : "macOS");
  await expect(shortcutRow(settings, "Open palette").locator(".shortcut-key-button")).toHaveText(`${altLabel}P`);

  // 2. Full Settings › Export and import includes custom shortcuts and imports them back
  await settings.getByRole("tab", { name: "Export and import" }).click();
  const downloadingFull = page.waitForEvent("download");
  await settings.getByRole("button", { name: "Export settings" }).click();
  const fullDownload = await downloadingFull;
  const fullText = readFileSync(await fullDownload.path(), "utf8");
  const fullFile: SettingsFile = JSON.parse(fullText);
  expect(fullFile.shortcuts?.[platform]?.bindings?.["toggle-canvas"]).toMatchObject({ code: "KeyG", alt: true });

  // Reset shortcuts, then import the shortcuts-only file through Settings › Export and import
  await settings.getByRole("tab", { name: "Shortcuts" }).click();
  await settings.getByRole("button", { name: "Reset all to defaults" }).click();
  await settings.getByRole("tab", { name: "Export and import" }).click();

  await settings.getByLabel("Settings file").setInputFiles({
    name: "mirador-shortcuts.json",
    mimeType: "application/json",
    buffer: Buffer.from(shortcutsFileText),
  });
  const shortcutsChoice = settings.getByRole("checkbox", { name: /Keyboard shortcuts/ });
  await expect(shortcutsChoice).toBeChecked();
  await settings.getByRole("button", { name: "Import", exact: true }).click();
  await expect(settings.getByRole("status")).toContainText("1 added");

  await settings.getByRole("tab", { name: "Shortcuts" }).click();
  await expect(shortcutRow(settings, "Show or hide canvas").locator(".shortcut-key-button")).toHaveText(`${altLabel}G`);
  await expect(shortcutRow(settings, "Open palette").locator(".shortcut-key-button")).toHaveText(`${altLabel}P`);

  // 3. Importing conflicting shortcuts in Settings › Export and import requires opt-in before overwriting
  const differentFile = JSON.stringify({
    schemaVersion: 1,
    shortcuts: { [platform]: { bindings: { palette: { code: "KeyM", alt: true } } } },
  });
  await settings.getByRole("tab", { name: "Export and import" }).click();
  await settings.getByLabel("Settings file").setInputFiles({
    name: "different-shortcuts.json",
    mimeType: "application/json",
    buffer: Buffer.from(differentFile),
  });
  const overwriteChoice = settings.getByRole("checkbox", { name: /Keyboard shortcuts/ });
  await expect(overwriteChoice).not.toBeChecked();
  await overwriteChoice.check();
  await settings.getByRole("button", { name: "Import", exact: true }).click();
  await expect(settings.getByRole("status")).toContainText("1 overwritten");

  await settings.getByRole("tab", { name: "Shortcuts" }).click();
  await expect(shortcutRow(settings, "Open palette").locator(".shortcut-key-button")).toHaveText(`${altLabel}M`);
});

test("unbinding or rebinding Bold stops Cmd/Ctrl+B in the formatted box and uses the new key", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("mirador-message-box", "formatted"));
  await signIn(page, host);
  const mac = await isMacPage(page);
  const primary = mac ? "Meta" : "Control";
  const altShiftLabel = mac ? "⌥⇧" : "Alt+Shift+";

  const newConversation = page.getByRole("button", { name: "+ New conversation" });
  const addButton = page.getByRole("button", { name: "+ Add a project directory" });
  await expect(newConversation.or(addButton)).toBeVisible();
  if (await addButton.isVisible()) await addWorkspace(page, host.projectDir);
  await startConversation(page);

  const box = page.locator(".composer:visible .formatted-box");
  const boxValue = () => box.evaluate((element) => (element as unknown as HTMLTextAreaElement).value);

  // Unbind Bold
  const settings = await openSettings(page, "Shortcuts");
  const boldRow = shortcutRow(settings, "Bold");
  await boldRow.getByRole("button", { name: "Clear" }).click();
  await expect(boldRow.locator(".shortcut-key-button")).toHaveText("Not set");
  await closeSettings(page, settings);

  // Primary+B no longer bolds
  await box.click();
  await page.keyboard.type("hello");
  for (let step = 0; step < 5; step++) await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press(`${primary}+KeyB`);
  await expect.poll(boxValue).toBe("hello");
  await expect(box.locator("strong")).toHaveCount(0);

  // Rebind Bold to Alt+Shift+B
  const reopened = await openSettings(page, "Shortcuts");
  const reopenedBoldRow = shortcutRow(reopened, "Bold");
  await reopenedBoldRow.locator(".shortcut-key-button").click();
  await page.keyboard.press("Alt+Shift+KeyB");
  await expect(reopenedBoldRow.locator(".shortcut-key-button")).toHaveText(`${altShiftLabel}B`);
  await closeSettings(page, reopened);

  // Primary+B still does not bold; Alt+Shift+B applies bold
  await box.click();
  await page.keyboard.press("End");
  for (let step = 0; step < 5; step++) await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press(`${primary}+KeyB`);
  await expect.poll(boxValue).toBe("hello");
  await page.keyboard.press("Alt+Shift+KeyB");
  await expect.poll(boxValue).toBe("**hello**");
});
