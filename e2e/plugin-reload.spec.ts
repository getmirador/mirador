import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { addWorkspace, createProfile, openPluginDetail, openPlugins, primaryModifier, signIn, startConversation, untilFramePainted } from "./helpers.ts";
import { TestHost, writeBunProgram } from "./test-host.ts";

const host = new TestHost({ fakePrograms: true });
const profileName = "plugin-reload";
const codeOf = (name: string) => join(host.root, `${name}-code`);
const beatsOf = (name: string) => join(host.root, `${name}-beats`);

/** Its tab, its window, its slash command and its background work all say the word its words.ts exports. */
const hostCode = (tool: string, beats: string) => `import { appendFileSync } from "node:fs";
import { WORD } from "./words.ts";

export default {
  items: {},
  tools: {
    ${tool}: {
      description: "Say the word.",
      command: { description: \`Say \${WORD}\` },
      input: { type: "object", properties: {} },
      run: () => WORD,
    },
  },
  workspaceTab: { state: () => ({ word: WORD }), action: () => WORD },
  window: { state: () => ({ word: WORD }) },
  background({ stopped }) {
    const beating = setInterval(() => appendFileSync(${JSON.stringify(beats)}, WORD + "\\n"), 100);
    stopped?.addEventListener("abort", () => clearInterval(beating));
  },
};
`;

const viewCode = `const page = document.createElement("main");
page.innerHTML = '<p id="word"></p><button>Say it</button><p id="answer"></p>';
document.body.append(page);
window.mirador.onState(({ word }) => (document.getElementById("word").textContent = word));
page.querySelector("button").addEventListener("click", () => window.mirador.send({}).then((answer) => (document.getElementById("answer").textContent = answer)));
`;

const writeWords = (name: string, code: string) => writeFileSync(join(codeOf(name), "words.ts"), code);
const sayFromNowOn = (name: string, word: string) => writeWords(name, `export const WORD = ${JSON.stringify(word)};\n`);

/** A folder of its own, linked into the plugins folder as a plugin's own checkout is. */
function linkedPlugin(name: string, title: string, api: number) {
  mkdirSync(codeOf(name), { recursive: true });
  writeFileSync(join(codeOf(name), "plugin.json"), JSON.stringify({ name, title, version: "1.0.0", api, canvas: { host: "host.ts", view: "view.js" } }));
  writeFileSync(join(codeOf(name), "host.ts"), hostCode(`say_${name}`, beatsOf(name)));
  writeFileSync(join(codeOf(name), "view.js"), viewCode);
  sayFromNowOn(name, "hello");
  mkdirSync(join(host.dataDir, "plugins"), { recursive: true });
  symlinkSync(codeOf(name), join(host.dataDir, "plugins", name), "junction");
}

const beatsSaying = (name: string, word: string) => (existsSync(beatsOf(name)) ? readFileSync(beatsOf(name), "utf8").split("\n").filter((line) => line === word).length : 0);

async function untilMoreBeats(name: string, word: string, more = 5) {
  const before = beatsSaying(name, word);
  await expect.poll(() => beatsSaying(name, word)).toBeGreaterThan(before + more);
}

test.beforeAll(async () => {
  writeBunProgram(host.fakeProgramsDir, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"), { FAKE_ACP_PROMPTS: join(host.root, "prompts") });
  linkedPlugin("wave", "Wave", 45);
  linkedPlugin("ripple", "Ripple", 44);
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

const tabFrame = (page: Page) => page.locator(".canvas-panel:visible .canvas-frame.workspace-tab iframe");
const tabView = (page: Page) => page.frameLocator(".canvas-panel:visible .canvas-frame.workspace-tab iframe");
const tabWord = (page: Page) => tabView(page).locator("#word");
const tabToggle = (page: Page, title: string) => page.locator(".canvas-panel:visible .workspace-tab-toggle").filter({ hasText: new RegExp(`^${title}$`) });
const composer = (page: Page) => page.locator(".composer:visible textarea");
const slashCommand = (page: Page, name: string) => page.getByRole("listbox", { name: "Slash commands" }).getByRole("option").filter({ hasText: name });

const windowWord = (window: Page) => window.locator(".item-window .canvas-frame.plugin iframe").contentFrame().locator("#word");

async function openPluginWindow(page: Page, title: string) {
  const opened = page.context().waitForEvent("page");
  await page.keyboard.press(`${await primaryModifier(page)}+KeyK`);
  const palette = page.getByLabel("Search conversations and actions");
  await palette.fill(`Open the ${title} window`);
  await palette.press("Enter");
  return opened;
}

async function askTab(page: Page) {
  await untilFramePainted(page, tabFrame(page));
  await tabView(page).getByRole("button", { name: "Say it" }).click();
  return tabView(page).locator("#answer");
}

async function pressReload(page: Page, title: string) {
  const plugins = await openPlugins(page);
  const plugin = await openPluginDetail(plugins, title);
  await plugin.getByRole("button", { name: `Reload ${title}` }).click();
  return { plugins, plugin };
}

const markUnreloaded = (page: Page) => page.evaluate(() => Object.assign(window, { notReloaded: true }));
const unreloaded = (page: Page) => page.evaluate(() => "notReloaded" in window);

test("a linked plugin's new code is in use once reloaded, on every page, and it goes at once when removed", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, profileName, "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: `${profileName} · opencode` });
  await startConversation(page, { withModels: false });
  const other = await page.context().newPage();
  await other.goto(page.url());
  for (const each of [page, other]) {
    await tabToggle(each, "Wave").click();
    await expect(tabWord(each)).toHaveText("hello");
    await markUnreloaded(each);
  }
  const waveWindow = await openPluginWindow(page, "Wave");
  await expect(windowWord(waveWindow)).toHaveText("hello");
  await markUnreloaded(waveWindow);

  await test.step("an edited module is in use after Reload: the tabs, the window and the slash command say the new word, none reloaded", async () => {
    await composer(other).fill("/wave");
    await expect(slashCommand(other, "/wave:say_wave")).toContainText("Say hello");

    sayFromNowOn("wave", "bonjour");
    const { plugin } = await pressReload(page, "Wave");
    await expect(plugin.getByRole("status")).toHaveText("Reloaded.");

    await expect(tabWord(other)).toHaveText("bonjour");
    await expect(windowWord(waveWindow)).toHaveText("bonjour");
    expect(await unreloaded(waveWindow)).toBe(true);
    await expect(slashCommand(other, "/wave:say_wave"), "the open menu follows").toContainText("Say bonjour");
    await page.keyboard.press("Escape");
    await expect(tabWord(page)).toHaveText("bonjour");
    await composer(page).fill("/wave");
    await expect(slashCommand(page, "/wave:say_wave")).toContainText("Say bonjour");
    for (const each of [page, other]) {
      await composer(each).fill("");
      expect(await unreloaded(each)).toBe(true);
    }
  });

  await test.step("the background work of the code from before has stopped", async () => {
    await expect.poll(() => beatsSaying("wave", "bonjour")).toBeGreaterThan(0);
    const oldBeats = beatsSaying("wave", "hello");
    await untilMoreBeats("wave", "bonjour");
    expect(beatsSaying("wave", "hello")).toBe(oldBeats);
  });

  await test.step("code that doesn't load says why, and what ran before goes on", async () => {
    writeWords("wave", 'throw new Error("the wave broke");\nexport const WORD = "nothing";\n');
    const { plugins, plugin } = await pressReload(page, "Wave");
    await expect(plugin.locator(".plugin-output")).toContainText("the wave broke");
    await expect(plugin.locator(".plugin-problem")).toContainText("Didn't load: the wave broke");
    await expect(plugin.getByText("What ran before goes on until it loads.")).toBeVisible();
    await expect(plugins.getByRole("button", { name: "Restart host" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(await askTab(page)).toHaveText("bonjour");
    await untilMoreBeats("wave", "bonjour");
  });

  await test.step("once fixed, Reload puts it to use and the problem goes", async () => {
    sayFromNowOn("wave", "hola");
    const { plugin } = await pressReload(page, "Wave");
    await expect(plugin.getByRole("status")).toHaveText("Reloaded.");
    await expect(plugin.locator(".plugin-output")).toHaveCount(0);
    await expect(plugin.locator(".plugin-problem")).toHaveCount(0);
    await expect(plugin.getByText("What ran before goes on until it loads.")).toHaveCount(0);
    await page.keyboard.press("Escape");
    for (const each of [page, other]) await expect(tabWord(each)).toHaveText("hola");
    await untilMoreBeats("wave", "hola");
  });

  await test.step("background work that can't be stopped waits for the restart, and says why", async () => {
    sayFromNowOn("ripple", "ahoy");
    const { plugins, plugin } = await pressReload(page, "Ripple");
    await expect(plugin.getByText("Mirador uses it as it is now from its next start: its background work can't be stopped while Mirador runs.")).toBeVisible();
    await expect(plugin.getByRole("status")).toHaveCount(0);
    await expect(plugins.getByText("Some plugin changes wait for Mirador's next start.")).toBeVisible();
    await untilMoreBeats("ripple", "hello");
    expect(beatsSaying("ripple", "ahoy")).toBe(0);

    await expect(plugins.getByRole("button", { name: "Restart host" })).toBeVisible();
    await plugins.getByRole("button", { name: "Restart when idle" }).click();
    await expect(plugins, "the page reloads once the restarted host answers").toBeHidden({ timeout: 60_000 });
    await expect.poll(() => beatsSaying("ripple", "ahoy")).toBeGreaterThan(0);
    await tabToggle(page, "Ripple").click();
    await expect(tabWord(page)).toHaveText("ahoy");
  });

  await test.step("removing a plugin while its tab shows takes the tab and the command at once, on both pages, and its window says it is gone", async () => {
    for (const each of [page, other]) {
      await tabToggle(each, "Wave").click();
      await expect(tabWord(each)).toHaveText("hola");
      await markUnreloaded(each);
    }
    const plugins = await openPlugins(page);
    const plugin = await openPluginDetail(plugins, "Wave");
    await plugin.getByText("Details", { exact: true }).click();
    await plugin.getByRole("button", { name: "Remove Wave" }).click();
    await plugin.getByRole("button", { name: "Confirm: Remove Wave" }).click();
    await expect(plugins.getByRole("list", { name: "Installed", exact: true }).getByRole("listitem")).toHaveCount(1);
    await expect(plugins.getByRole("button", { name: "Restart host" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    for (const each of [page, other]) {
      await expect(tabToggle(each, "Wave")).toHaveCount(0);
      await expect(tabWord(each)).toHaveCount(0);
      await composer(each).fill("/");
      await expect(slashCommand(each, "/ripple:say_ripple")).toBeVisible();
      await expect(slashCommand(each, "/wave:say_wave")).toHaveCount(0);
      expect(await unreloaded(each)).toBe(true);
    }
    await expect(waveWindow.locator(".plugin-window-missing")).toHaveText("No plugin named wave with a window of its own is installed.");
    const beatsLeft = beatsSaying("wave", "hola");
    await untilMoreBeats("ripple", "ahoy");
    expect(beatsSaying("wave", "hola")).toBe(beatsLeft);
    expect(readFileSync(join(codeOf("wave"), "words.ts"), "utf8"), "the linked folder stays").toContain("hola");
  });
});
