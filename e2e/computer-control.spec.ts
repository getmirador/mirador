import { mkdirSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import type { ComputerSetupRequest, ComputerStatus } from "../shared/computer-setup.ts";
import { TOKEN_COOKIE } from "../shared/protocol.ts";
import { serveFakeDriverRelease } from "../tests/fake-driver-release.ts";
import { addWorkspace, createProfile, openSettings, sendMessage, signIn, startConversation, waitForTurnToEnd } from "./helpers.ts";
import { scratchPath, TestHost, writeBunProgram } from "./test-host.ts";

// The stand-in for the driver is a shell script.
test.skip(process.platform === "win32");
test.describe.configure({ mode: "serial" });

const isMac = process.platform === "darwin";
const onNewMac = isMac && parseInt(release()) >= 26;
const scratch = scratchPath("computer-control");
const grantsFile = join(scratch, "grants.json");
const allowInMacos = (allowed: boolean) => writeFileSync(grantsFile, JSON.stringify({ accessibility: allowed, screen_recording: allowed }));

const NOTES = 1;
const CHROME = 2;
const MIRADOR = 3;

let driver: Awaited<ReturnType<typeof serveFakeDriverRelease>>;
let host: TestHost;
let page: Page;

test.beforeAll(async ({ browser }) => {
  mkdirSync(scratch, { recursive: true });
  allowInMacos(false);
  driver = await serveFakeDriverRelease(join(scratch, "release"));
  host = new TestHost({ fakePrograms: true, environment: { MIRADOR_COMPUTER_DRIVER_RELEASE: JSON.stringify(driver.release), FAKE_DRIVER_GRANTS: grantsFile, DISPLAY: ":0" } });
  writeBunProgram(host.fakeProgramsDir, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"), { FAKE_ACP_PROMPTS: join(host.root, "prompts") });
  await host.start();
  page = await browser.newPage();
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, "desk", "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "desk · opencode" });
  await startConversation(page, { withModels: false });
});
test.afterAll(async () => {
  await page?.close();
  await host?.stop();
  await host?.cleanUp();
  driver?.stop();
});

const callTool = (tool: string, input: object) => sendMessage(page, `CANVAS ${tool} ${JSON.stringify(input)}`);
const look = (window: number) => callTool("computer_look", { window, screenshot: false });
const scrollInFront = () => callTool("computer_act", { window: NOTES, action: "scroll", direction: "down", foreground: true });

const waitingCard = () => page.locator(".permission.pending:visible");
const lastReply = () => page.locator(".timeline:visible .message.agent").last();
const answer = (option: string) => waitingCard().getByRole("button", { name: option, exact: true }).click();
const yoloBadge = () => page.locator(".chat-header:visible .yolo-on");

async function expectButtonsStayInTheHeader(width: number) {
  const header = page.locator(".chat-header:visible");
  await page.locator(".workspace-area:visible").evaluate((area, width) => (area.style.gridTemplateColumns = `${width}px 7px minmax(0, 1fr)`), width);
  await expect.poll(async () => Math.round((await header.boundingBox())!.width)).toBe(width);
  const bar = (await header.boundingBox())!;
  for (const button of await header.locator(".title-line button:visible").all()) {
    const box = (await button.boundingBox())!;
    expect(box.x + box.width, `${await button.getAttribute("class")} at ${width}px`).toBeLessThanOrEqual(bar.x + bar.width);
    expect(box.y, `one line at ${width}px`).toBeLessThan(bar.y + 30);
  }
  const [yolo, computerYolo] = await Promise.all([yoloBadge().first().boundingBox(), yoloBadge().last().boundingBox()]);
  expect(computerYolo!.x, `badges apart at ${width}px`).toBeGreaterThan(yolo!.x + yolo!.width);
}

async function turnOnInConversationSettings(name: string) {
  await page.locator(".chat-header:visible .conversation-settings-toggle").click();
  const choice = page.getByRole("checkbox", { name, exact: true });
  await choice.click();
  await expect(choice).toBeChecked();
  await page.keyboard.press("Escape");
}

test("an agent can't control the computer until it is set up in Settings, which on macOS waits for its permissions", async () => {
  await look(NOTES);
  await waitForTurnToEnd(page);
  await expect(lastReply()).toContainText("computer_look not found");

  const settings = await openSettings(page, "Computer");
  const experimentalBadge = settings.getByRole("heading", { name: "Computer control" }).locator(".settings-experimental");
  await expect(experimentalBadge).toHaveText("Experimental");
  await expect(experimentalBadge).toHaveAttribute("data-hint", "Still evolving and may have rough edges.");
  const searchBefore = settings.getByRole("searchbox", { name: "Search settings" });
  await searchBefore.fill("experimental");
  await expect(settings.getByRole("region", { name: "Settings found" }).getByRole("heading", { name: "Computer control" })).toBeVisible();
  await searchBefore.fill("");
  await settings.getByRole("button", { name: /^Set up \(downloads .* MB\)$/ }).click();
  if (onNewMac) {
    const helper = settings.locator(".computer-app-helper");
    const appPath = helper.locator(".computer-app-path");
    await expect(appPath).toContainText("cua-driver");
    const expectedPath = (await appPath.textContent())!;
    await expect(helper.getByRole("button", { name: "Show in Finder", exact: true })).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { __copied?: string }).__copied = "";
      navigator.clipboard.writeText = async (text) => {
        (window as unknown as { __copied?: string }).__copied = text;
      };
    });
    await helper.getByRole("button", { name: "Copy path", exact: true }).click();
    await expect(helper.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __copied?: string }).__copied)).toBe(expectedPath);

    const search = settings.getByRole("searchbox", { name: "Search settings" });
    await search.fill("System & App Protection Override");
    await expect(settings.getByRole("region", { name: "Settings found" }).getByRole("heading", { name: "Computer control" })).toBeVisible();
    await search.fill("");

    const accessibility = settings.locator("[data-grant=accessibility]");
    await expect(accessibility).toContainText("System & App Protection Override");
    await expect(accessibility).toContainText("Missing");
    await expect(accessibility.getByRole("button", { name: "Open System & App Protection Override in System Settings" })).toBeVisible();
    await expect(accessibility.locator(".computer-steps")).toContainText("Choose Apps");
    await expect(accessibility.locator(".computer-steps")).toContainText("Override System Protections");
    await expect(accessibility.locator(".computer-steps")).toContainText("Mirador Computer Control");

    const screenRecording = settings.locator("[data-grant=screenRecording]");
    await expect(screenRecording).toContainText("Screen & System Audio Recording");
    await expect(screenRecording).toContainText("Missing");
    await expect(screenRecording.getByRole("button", { name: "Open Screen & System Audio Recording in System Settings" })).toBeVisible();
    await expect(screenRecording.locator(".computer-steps")).toContainText("upper list");
    await expect(screenRecording.locator(".computer-steps")).toContainText("System Audio Recording Only");
    await expect(settings.getByRole("checkbox", { name: "Agents may control this computer" })).toHaveCount(0);

    writeFileSync(grantsFile, JSON.stringify({ accessibility: true, screen_recording: false }));
    await expect(accessibility).toContainText("Allowed");
    await expect(accessibility.locator(".computer-steps")).toHaveCount(0);
    await expect(screenRecording).toContainText("Missing");
    await expect(screenRecording.locator(".computer-steps")).toBeVisible();
    allowInMacos(true);
  } else if (isMac) {
    const accessibility = settings.locator("[data-grant=accessibility]");
    await expect(accessibility).toContainText("Missing");
    await expect(accessibility.getByRole("button", { name: "Open Accessibility in System Settings" })).toBeVisible();
    await expect(settings.locator(".computer-steps")).toContainText("Mirador Computer Control");
    await expect(settings.getByRole("checkbox", { name: "Agents may control this computer" })).toHaveCount(0);
    allowInMacos(true);
  }
  await expect(settings.getByRole("checkbox", { name: "Agents may control this computer" })).toBeChecked();
  await expect(settings.locator(".computer-state")).toHaveText("Ready");
  if (onNewMac) await expect(settings).toContainText("bypass the private window picker");
  await settings.getByRole("button", { name: "Close" }).click();
});

test("an app asks once in a conversation, a browser says what it opens up, and Mirador itself can't be controlled", async () => {
  await look(NOTES);
  await expect(waitingCard()).toContainText("Permission needed: Control Notes");
  await expect(waitingCard()).toContainText("clicks and types in them in the background");
  await expect(waitingCard().getByRole("button")).toHaveText(["Allow in this conversation", "Deny"]);
  await answer("Allow in this conversation");
  await waitForTurnToEnd(page);
  await expect(lastReply()).toContainText('Notes, window 1 "Shopping"');
  await expect(page.locator(".permission.resolved:visible").last()).toContainText("Allow in this conversation");

  await look(NOTES);
  await waitForTurnToEnd(page);
  await expect(page.locator(".permission:visible")).toHaveCount(1);

  await look(CHROME);
  await expect(waitingCard()).toContainText("the agent can use the sites you are signed in to");
  await answer("Deny");
  await waitForTurnToEnd(page);
  await expect(lastReply()).toContainText("The user said no: you may not control Google Chrome.");

  await look(MIRADOR);
  await waitForTurnToEnd(page);
  await expect(lastReply()).toContainText("it shows Mirador, which can't be controlled");
  await expect(page.locator(".permission:visible")).toHaveCount(2);
});

test("taking over the mouse and keyboard asks by itself, for as long as you choose", async () => {
  await scrollInFront();
  await expect(waitingCard()).toContainText("Permission needed: Bring Notes to the front");
  await expect(waitingCard().getByRole("button")).toHaveText(["Allow until this turn ends", "Allow once", "Allow in this conversation", "Deny"]);
  await answer("Allow until this turn ends");
  await waitForTurnToEnd(page);
  await expect(lastReply()).toContainText("Notes: scroll done.");

  await scrollInFront();
  await expect(waitingCard()).toContainText("Bring Notes to the front");
  await answer("Allow in this conversation");
  await waitForTurnToEnd(page);

  const asked = await page.locator(".permission:visible").count();
  await scrollInFront();
  await waitForTurnToEnd(page);
  await expect(lastReply()).toContainText("Notes: scroll done.");
  await expect(page.locator(".permission:visible")).toHaveCount(asked);
});

test("a request still waiting is withdrawn when the turn is stopped", async () => {
  await look(CHROME);
  await expect(waitingCard()).toBeVisible();
  await page.locator(".composer:visible").getByRole("button", { name: "Stop", exact: true }).click();
  await waitForTurnToEnd(page);
  await expect(waitingCard()).toHaveCount(0);
});

test("switched off in Settings while a request waits, the request goes away", async () => {
  await look(CHROME);
  await expect(waitingCard()).toBeVisible();
  const settings = await openSettings(page, "Computer");
  const switchedOn = settings.getByRole("checkbox", { name: "Agents may control this computer" });
  await switchedOn.click();
  await expect(settings.locator(".computer-state")).toHaveText("Off");
  if (onNewMac) await expect(settings).not.toContainText("bypass the private window picker");
  await expect(waitingCard()).toHaveCount(0);
  await switchedOn.click();
  await expect(switchedOn).toBeChecked();
  await settings.getByRole("button", { name: "Close" }).click();
  await waitForTurnToEnd(page);
  await expect(lastReply()).toContainText("Computer control is off");
});

async function joinedPhone(browser: Browser) {
  const code = /Invite code: (\S+)/.exec(host.mirador("invite"))![1]!;
  const joined = await fetch(`${host.origin}/join`, { method: "POST", body: JSON.stringify({ code, name: "Phone" }) });
  const { token } = (await joined.json()) as { token: string };
  const device = await browser.newContext();
  await device.addCookies([{ name: TOKEN_COOKIE, value: token, url: host.origin }]);
  const devicePage = await device.newPage();
  await devicePage.goto(`${host.origin}/mirador-ca.pem`);
  return devicePage;
}

/** What the host answers a request over a socket that, like the phone app's, doesn't ask for the profiles' launch settings. */
const askedByThePhone = (devicePage: Page, request: ComputerSetupRequest) =>
  devicePage.evaluate(
    (request) =>
      new Promise<{ status?: ComputerStatus; message?: string }>((resolve) => {
        const socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws`);
        let asked = false;
        socket.onmessage = ({ data }) => {
          const answer = JSON.parse(String(data));
          if (answer.type !== "computer.status" && !(asked && answer.type === "error")) return;
          if (asked) {
            socket.close();
            return resolve(answer);
          }
          asked = true;
          socket.send(JSON.stringify(request));
        };
      }),
    request,
  );

test("the owner's phone checks it and switches it off and on, but only Mirador's own pages set it up or take it away", async ({ browser }) => {
  const phone = await joinedPhone(browser);
  if (isMac) {
    allowInMacos(false);
    expect((await askedByThePhone(phone, { type: "computer.check" })).status).toMatchObject({ grants: { accessibility: false, screenRecording: false } });
    allowInMacos(true);
    expect((await askedByThePhone(phone, { type: "computer.check" })).status).toMatchObject({ grants: { accessibility: true, screenRecording: true } });
  }
  const settings = await openSettings(page, "Computer");
  const switchedOn = settings.getByRole("checkbox", { name: "Agents may control this computer" });
  await expect(switchedOn).toBeChecked();

  expect((await askedByThePhone(phone, { type: "computer.switch", on: false })).status).toMatchObject({ on: false });
  await expect(switchedOn).not.toBeChecked();
  expect((await askedByThePhone(phone, { type: "computer.switch", on: true })).status).toMatchObject({ on: true });
  await expect(switchedOn).toBeChecked();

  const forOwnPagesAlone: ComputerSetupRequest[] = [
    { type: "computer.set-up" },
    { type: "computer.cancel" },
    { type: "computer.remove" },
    { type: "computer.show-grant", grant: "accessibility" },
    { type: "computer.show-driver" },
  ];
  for (const request of forOwnPagesAlone)
    expect(await askedByThePhone(phone, request), request.type).toMatchObject({ message: "Only Mirador's own pages set up computer control." });
  await expect(settings.locator(".computer-state")).toHaveText("Ready");
  await settings.getByRole("button", { name: "Close" }).click();
  await phone.context().close();
});

test("only the computer's own YOLO lets the agent into an app without asking, and never takes the mouse", async () => {
  await startConversation(page, { withModels: false });
  await turnOnInConversationSettings("YOLO");
  await look(NOTES);
  await expect(waitingCard()).toContainText("Control Notes");
  await answer("Deny");
  await waitForTurnToEnd(page);

  await turnOnInConversationSettings("Computer YOLO");
  await expect(yoloBadge()).toHaveText(["YOLO", "Computer YOLO"]);
  await expect(yoloBadge().last().locator("svg")).toBeHidden();
  for (const width of [560, 480, 440, 377]) await expectButtonsStayInTheHeader(width);
  await expect(yoloBadge().last().locator("svg")).toBeVisible();
  await page.locator(".workspace-area:visible").evaluate((area) => (area.style.gridTemplateColumns = ""));

  await look(CHROME);
  await waitForTurnToEnd(page);
  await expect(lastReply()).toContainText('Google Chrome, window 2 "Bank"');

  await scrollInFront();
  await expect(waitingCard()).toContainText("Bring Notes to the front");
  await answer("Deny");
  await waitForTurnToEnd(page);
  await expect(page.locator(".permission:visible")).toHaveCount(2);
});

test("switched off in Settings, agents lose the computer, and Remove takes the driver away", async () => {
  const settings = await openSettings(page, "Computer");
  await settings.getByRole("checkbox", { name: "Agents may control this computer" }).click();
  await expect(settings.locator(".computer-state")).toHaveText("Off");
  await settings.getByRole("button", { name: "Close" }).click();
  await expect(yoloBadge()).toHaveText(["YOLO"]);
  await look(CHROME);
  await waitForTurnToEnd(page);
  await expect(lastReply()).toContainText("computer_look not found");

  const again = await openSettings(page, "Computer");
  await again.getByRole("button", { name: "Remove", exact: true }).click();
  await again.getByRole("button", { name: "Confirm: Remove" }).click();
  await expect(again.getByRole("button", { name: /^Set up \(downloads .* MB\)$/ })).toBeVisible();
});
