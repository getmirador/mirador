import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type FrameLocator, type Page } from "@playwright/test";
import { actAsDesktopApp, addWorkspace, createProfile, signIn, startConversation, untilFramePainted } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

const host = new TestHost();
let fileA = "";
let fileB = "";

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  mkdirSync(host.projectDir, { recursive: true });
  fileA = join(host.projectDir, "report.pdf");
  fileB = join(host.projectDir, "notes.txt");
  writeFileSync(fileA, "pdf");
  writeFileSync(fileB, "notes");

  const pluginDir = join(host.dataDir, "plugins", "dragger");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "plugin.json"),
    JSON.stringify({ name: "dragger", title: "Dragger", version: "1.0.0", api: 44, canvas: { host: "host.ts", view: "view.js" } }),
  );
  writeFileSync(
    join(pluginDir, "host.ts"),
    `export default {
      items: {},
      tools: {},
      workspaceTab: { title: "Dragger", state: () => ({ files: [${JSON.stringify(fileA)}, ${JSON.stringify(fileB)}] }) },
      window: { state: () => ({ files: [${JSON.stringify(fileA)}, ${JSON.stringify(fileB)}] }) },
    };\n`,
  );
  writeFileSync(
    join(pluginDir, "view.js"),
    `let latest = null;
    window.mirador.onState((s) => {
      latest = s;
      if (document.getElementById("available")) return;
      const available = typeof window.mirador.startFileDrag === "function";
      document.body.innerHTML =
        '<div id="available">' + (available ? "yes" : "no") + '</div>' +
        '<button id="drag-files">Drag files</button>' +
        '<button id="drag-empty">Drag empty</button>';
      document.getElementById("drag-files").onclick = () => window.mirador.startFileDrag?.(latest.files);
      document.getElementById("drag-empty").onclick = () => window.mirador.startFileDrag?.(["", null]);
    });\n`,
  );

  await host.start();
});

test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

const toolFrame = (page: Page): FrameLocator => page.frameLocator(".plugin-tool-pane:visible .canvas-frame.plugin iframe");
const tabFrame = (page: Page): FrameLocator => page.frameLocator(".canvas-panel:visible .canvas-frame.workspace-tab iframe");

test("plugin workspace tab and window forward startFileDrag to the desktop app with its nonce, and hide it in a browser tab", async ({ page, context }) => {
  let conversationUrl = "";

  await test.step("in Mirador Desktop, both inline plugin tool and workspace tab expose startFileDrag and send desktop-start-file-drag with the nonce", async () => {
    const sent = await actAsDesktopApp(page, { nonce: "drag-nonce", items: [] });
    await signIn(page, host);
    await addWorkspace(page, host.projectDir);
    const profiles = await createProfile(page, "DraggerProfile", "");
    await profiles.getByRole("button", { name: "Close" }).click();

    // Workspace tab exposes startFileDrag and forwards desktop-start-file-drag with the nonce
    await page.getByLabel("Agent", { exact: true }).selectOption({ label: "DraggerProfile · Claude Code" });
    await startConversation(page, { withModels: false });
    conversationUrl = page.url();
    await page.locator(".canvas-panel:visible .workspace-tab-toggle", { hasText: "Dragger" }).click();
    await expect(tabFrame(page).locator("#available")).toHaveText("yes");
    await untilFramePainted(page, page.locator(".canvas-panel:visible .canvas-frame.workspace-tab iframe"));

    await tabFrame(page).locator("#drag-empty").click();
    await tabFrame(page).locator("#drag-files").click();
    await expect
      .poll(async () => (await sent()).filter((message) => message.type === "desktop-start-file-drag"))
      .toEqual([{ type: "desktop-start-file-drag", nonce: "drag-nonce", paths: [fileA, fileB] }]);

    // Inline plugin tool pane also exposes startFileDrag and forwards with the nonce
    await page.locator('section.tools li.tool-row[data-tool-plugin="dragger"]').click();
    await expect(toolFrame(page).locator("#available")).toHaveText("yes");
    await untilFramePainted(page, page.locator(".plugin-tool-pane:visible .canvas-frame.plugin iframe"));

    await toolFrame(page).locator("#drag-files").click();
    await expect
      .poll(async () => (await sent()).filter((message) => message.type === "desktop-start-file-drag").length)
      .toBe(2);
  });

  await test.step("in a plain browser tab, startFileDrag is absent in both the plugin tool and workspace tab", async () => {
    const browserPage = await context.newPage();
    await browserPage.goto(conversationUrl);
    await browserPage.locator(".canvas-panel:visible .workspace-tab-toggle", { hasText: "Dragger" }).click();
    await expect(tabFrame(browserPage).locator("#available")).toHaveText("no");

    await browserPage.locator('section.tools li.tool-row[data-tool-plugin="dragger"]').click();
    await expect(toolFrame(browserPage).locator("#available")).toHaveText("no");
    await browserPage.close();
  });
});
