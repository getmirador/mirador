import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type FrameLocator, type Page } from "@playwright/test";
import { createProfile, primaryModifier, signIn, untilFramePainted } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

const host = new TestHost();
let targetFolder = "";
let secondFolder = "";
let thirdFolder = "";
let missingFolder = "";

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  targetFolder = join(host.dataDir, "target-project");
  secondFolder = join(host.dataDir, "second-project");
  thirdFolder = join(host.dataDir, "third-project");
  missingFolder = join(host.dataDir, "never-created-folder");
  mkdirSync(targetFolder, { recursive: true });
  mkdirSync(secondFolder, { recursive: true });
  mkdirSync(thirdFolder, { recursive: true });

  const pluginDir = join(host.dataDir, "plugins", "opener");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "plugin.json"),
    JSON.stringify({ name: "opener", title: "Opener", version: "1.0.0", api: 34, canvas: { host: "host.ts", view: "view.js" } }),
  );
  writeFileSync(
    join(pluginDir, "host.ts"),
    `export default {
      items: {},
      tools: {},
      workspaceTab: { title: "Opener", state: () => ({ target: ${JSON.stringify(targetFolder)}, second: ${JSON.stringify(secondFolder)}, missing: ${JSON.stringify(missingFolder)} }) },
      window: { state: () => ({ target: ${JSON.stringify(targetFolder)}, second: ${JSON.stringify(secondFolder)}, third: ${JSON.stringify(thirdFolder)}, missing: ${JSON.stringify(missingFolder)} }) },
    };\n`,
  );
  writeFileSync(
    join(pluginDir, "view.js"),
    `let latest = null;
    window.mirador.onState((s) => {
      latest = s;
      if (document.getElementById("status")) return;
      document.body.innerHTML =
        '<button id="open-target">Open target</button>' +
        '<button id="open-second">Open second</button>' +
        '<button id="open-third">Open third</button>' +
        '<button id="open-missing">Open missing</button>' +
        '<button id="open-undef">Open undefined</button>' +
        '<div id="status">ready</div>';
      const run = (path) => {
        window.mirador.openWorkspace(path).then(
          () => { document.getElementById("status").textContent = "opened"; },
          (err) => { document.getElementById("status").textContent = "error: " + (err && err.message || String(err)); },
        );
      };
      document.getElementById("open-target").onclick = () => run(latest.target);
      document.getElementById("open-second").onclick = () => run(latest.second);
      document.getElementById("open-third").onclick = () => run(latest.third);
      document.getElementById("open-missing").onclick = () => run(latest.missing);
      document.getElementById("open-undef").onclick = () => run(undefined);
    });\n`,
  );

  await host.start();
});

test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

const toolFrame = (page: Page): FrameLocator => page.frameLocator(".plugin-tool-pane:visible .canvas-frame.plugin iframe");
const popupFrame = (popup: Page): FrameLocator => popup.frameLocator(".canvas-frame.plugin iframe");

test("plugin inline tool, standalone window, and workspace tab open existing folders as workspaces and refuse missing or invalid paths", async ({ page }) => {
  await signIn(page, host);
  const profiles = await createProfile(page, "OpenerProfile", "");
  await profiles.getByRole("button", { name: "Close" }).click();

  await test.step("inline Tools pane refuses missing and undefined paths without creating directories on disk", async () => {
    await page.locator('section.tools li.tool-row[data-tool-plugin="opener"]').click();
    await expect(toolFrame(page).locator("#status")).toHaveText("ready");
    await untilFramePainted(page, page.locator(".plugin-tool-pane:visible .canvas-frame.plugin iframe"));

    await toolFrame(page).locator("#open-undef").click();
    await expect(toolFrame(page).locator("#status")).toContainText("error: The folder path is empty.");
    expect(existsSync(join(process.cwd(), "undefined"))).toBe(false);

    await toolFrame(page).locator("#open-missing").click();
    await expect(toolFrame(page).locator("#status")).toContainText("error:");
    expect(existsSync(missingFolder)).toBe(false);
  });

  await test.step("inline Tools pane opens an existing folder, adds it as a workspace, and leaves the tool pane", async () => {
    await toolFrame(page).locator("#open-target").click();
    await expect(page.locator(".plugin-tool-pane:visible")).toHaveCount(0);
    await expect(page.locator("section.workspace .workspace-name", { hasText: "target-project" })).toBeVisible();
    await expect(page).toHaveURL(/#\/c\//);
  });

  await test.step("standalone plugin window opens another existing folder in the main window and refuses missing ones", async () => {
    await page.locator('section.tools li.tool-row[data-tool-plugin="opener"]').click();
    const popupPromise = page.context().waitForEvent("page");
    await page.locator(".plugin-tool-pane:visible .tool-pane-popout").click();
    const popup = await popupPromise;
    await expect(popupFrame(popup).locator("#status")).toHaveText("ready");
    await untilFramePainted(popup, popup.locator(".canvas-frame.plugin iframe"));

    await popupFrame(popup).locator("#open-missing").click();
    await expect(popupFrame(popup).locator("#status")).toContainText("error:");
    expect(existsSync(missingFolder)).toBe(false);

    await popupFrame(popup).locator("#open-second").click();
    await expect(popupFrame(popup).locator("#status")).toHaveText("opened");
    await expect(page.locator("section.workspace .workspace-name", { hasText: "second-project" })).toBeVisible();
    await expect(page.locator(".plugin-tool-pane:visible")).toHaveCount(0);
    await expect(page).toHaveURL(/#\/c\//);
    await popup.close();
  });

  await test.step("workspace tab in a popped-out canvas window propagates errors and opens an existing folder", async () => {
    const secondConvUrl = page.url();
    await page.locator(".canvas-panel:visible .workspace-tab-toggle", { hasText: "Opener" }).click();
    const tabFrame = page.frameLocator(".canvas-panel:visible .canvas-frame.workspace-tab iframe");
    await expect(tabFrame.locator("#status")).toHaveText("ready");

    // Pop out the canvas window via command palette, matching canvas-window.spec.ts.
    const canvasPopupPromise = page.context().waitForEvent("page");
    await page.keyboard.press(`${await primaryModifier(page)}+KeyK`);
    const palette = page.getByLabel("Search conversations and actions");
    await palette.fill("Move canvas to its own window");
    await palette.press("Enter");
    const canvasPopup = await canvasPopupPromise;
    await canvasPopup.locator(".canvas-panel:visible .workspace-tab-toggle", { hasText: "Opener" }).click();
    const poppedTabFrame = canvasPopup.frameLocator(".canvas-panel:visible .canvas-frame.workspace-tab iframe");
    await expect(poppedTabFrame.locator("#status")).toHaveText("ready");
    await untilFramePainted(canvasPopup, canvasPopup.locator(".canvas-panel:visible .canvas-frame.workspace-tab iframe"));

    await poppedTabFrame.locator("#open-missing").click();
    await expect(poppedTabFrame.locator("#status")).toContainText("error:");
    expect(existsSync(missingFolder)).toBe(false);

    await poppedTabFrame.locator("#open-target").click();
    await expect(page).not.toHaveURL(secondConvUrl);
    // Opening target-project switches the main window (and popped canvas window) to target-project's conversation,
    // hiding second-project's kept canvas panel while its openWorkspace() promise resolves inside that iframe.
    await expect(canvasPopup.frameLocator(".canvas-frame.workspace-tab iframe").locator("#status")).toHaveText("opened");
    await canvasPopup.close();
  });
});

test("a plugin window without a main window opens the conversation it started, not one another window started just before", async ({ page }) => {
  await signIn(page, host);
  const startedBy = new Map<string, string>();
  let ownRequestId: string | null = null;
  await page.context().routeWebSocket(/\/ws\?/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const sent = JSON.parse(String(message)) as { type: string; requestId?: string };
      if (sent.type !== "conversation.create" || ownRequestId !== null) return server.send(message);
      ownRequestId = sent.requestId ?? "plugin-window";
      server.send(JSON.stringify({ ...sent, requestId: "another-window" }));
      server.send(JSON.stringify({ ...sent, requestId: ownRequestId }));
    });
    server.onMessage((message) => {
      const received = JSON.parse(String(message)) as { type: string; requestId?: string; conversationId?: string };
      if (received.type === "conversation.created") startedBy.set(received.requestId === ownRequestId ? "plugin-window" : received.requestId!, received.conversationId!);
      socket.send(message);
    });
  });
  await page.locator('section.tools li.tool-row[data-tool-plugin="opener"]').click();
  const popupOpens = page.context().waitForEvent("page");
  await page.locator(".plugin-tool-pane:visible .tool-pane-popout").click();
  const popup = await popupOpens;
  await expect(popupFrame(popup).locator("#status")).toHaveText("ready");
  await untilFramePainted(popup, popup.locator(".canvas-frame.plugin iframe"));
  await page.close();

  const mainWindowOpens = popup.context().waitForEvent("page");
  await popupFrame(popup).locator("#open-third").click();
  const mainWindow = await mainWindowOpens;
  await expect(mainWindow).toHaveURL(/#\/c\/.+/);
  const opened = new URL(mainWindow.url()).hash.slice("#/c/".length);
  expect([...startedBy].filter(([, conversationId]) => conversationId === opened).map(([window]) => window)).toEqual(["plugin-window"]);
  await expect(mainWindow.locator("section.workspace .workspace-name", { hasText: "third-project" })).toBeVisible();
});
