import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { FakeClaudeApi, subscriptionEnvironment } from "./fake-claude-api.ts";
import { addWorkspace, callCanvasTool, createProfile, lastAgentMessage, reloadFromRestartedHost, sendMessage, signIn, startConversation, startInManualMode, turnOnYolo, waitForTurnToEnd } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

const host = new TestHost();
const api = new FakeClaudeApi();
const PROFILE = "usage limited";
const CONTINUE = "Continue where you left off.";
const AUTO_COMPACT_WINDOW = 100_000;
/** Claude Code names the window it hit, such as "session limit" or "5-hour limit". */
const LIMIT_REACHED = /You've hit your .+ limit · resets/;

/** A plugin whose tool sends the conversation that calls it a message of the plugin's own, once its turn is over. */
function writeRemindersPlugin(folder: string) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name: "reminders", title: "Reminders", version: "1.0.0", api: 9, canvas: { host: "host.ts", view: "view.js" } }));
  writeFileSync(join(folder, "view.js"), "export {};\n");
  writeFileSync(
    join(folder, "host.ts"),
    `export default {
  items: {},
  tools: {
    remind_after_turn: {
      description: "Remind the conversation of something once its turn is over.",
      input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      async run({ text }, context) {
        void context.prompt(text, { afterTurn: true });
        return "It will be.";
      },
    },
  },
};
`,
  );
}

test.beforeAll(async () => {
  writeRemindersPlugin(join(host.dataDir, "plugins", "reminders"));
  cpSync(join(import.meta.dirname, "..", "tests", "fixtures", "canvas-plugins", "board"), join(host.dataDir, "plugins", "board"), { recursive: true });
  await api.start();
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
  api.stop();
});

const notice = (page: Page) => page.getByRole("region", { name: "Usage limit" });
const queued = (page: Page) => page.locator(".queue .queued-text");
const userMessages = (page: Page) => page.locator(".message.user");

async function handOver(callerId: string, task: string) {
  const handedOver = await callCanvasTool(host, callerId, "hand_over", { profile: PROFILE, task });
  return handedOver.match(/^Handed over to ([0-9a-f-]+)\.$/)![1]!;
}

test("at Claude's usage limit, queued messages wait for the reset instead of failing one after another, also across a host restart", async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, PROFILE, `${subscriptionEnvironment(api)}\nCLAUDE_CODE_AUTO_COMPACT_WINDOW=${AUTO_COMPACT_WINDOW}`);
  await startInManualMode(profiles);
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: `${PROFILE} · Claude Code` });
  await startConversation(page);

  await test.step("the turn the limit stops shows Claude Code's words, and when the agent continues", async () => {
    await sendMessage(page, "first task");
    await expect(page.locator(".usage-limit-line")).toContainText(LIMIT_REACHED, { timeout: 120_000 });
    await expect(page.locator(".error-line")).toHaveCount(0);
    await expect(notice(page)).toContainText("the agent continues by itself at");
    await waitForTurnToEnd(page);
  });

  await test.step("messages sent meanwhile wait in the queue, and still do after a host restart", async () => {
    await sendMessage(page, "second task");
    await sendMessage(page, "third task");
    await expect(queued(page)).toHaveText(["second task", "third task"]);
    await host.restart();
    await reloadFromRestartedHost(page);
    await expect(notice(page)).toContainText("the agent continues by itself at", { timeout: 60_000 });
    await expect(queued(page)).toHaveText(["second task", "third task"]);
    expect(api.refused).toContain("first task");
    expect(api.refused.concat(api.answered).filter((text) => /second task|third task/.test(text))).toEqual([]);
  });

  await test.step("Continue now asks the agent to continue where it left off, and the queued messages follow", async () => {
    api.limited = false;
    await notice(page).getByRole("button", { name: "Continue now" }).click();
    await expect(notice(page)).toHaveCount(0);
    await expect(userMessages(page)).toHaveText(["first task", CONTINUE, "second task", "third task"], { timeout: 120_000 });
    await expect(queued(page)).toHaveCount(0);
    await expect(lastAgentMessage(page)).toHaveText("Answered: third task", { timeout: 120_000 });
    await waitForTurnToEnd(page);
  });

  await test.step("Stop waiting: the agent does not continue by itself, and a message queued meanwhile goes out with the one the limit stopped", async () => {
    api.limited = true;
    await sendMessage(page, "fourth task");
    await expect(notice(page)).toBeVisible({ timeout: 120_000 });
    await waitForTurnToEnd(page);
    await sendMessage(page, "fifth task");
    await expect(queued(page)).toHaveText(["fifth task"]);
    api.limited = false;
    await notice(page).getByRole("button", { name: "Stop waiting" }).click();
    await expect(page.locator(".notice-line", { hasText: "Stopped waiting for the usage limit to reset" })).toBeVisible();
    await expect(lastAgentMessage(page)).toHaveText(/^Answered: fourth task\s+fifth task$/, { timeout: 120_000 });
    await expect(userMessages(page).last()).toHaveText("fifth task");
    expect(api.answered.filter((text) => text.endsWith(CONTINUE))).toHaveLength(1);
  });
});

test("a reset further off than a timer can wait leaves continuing to you, rather than continuing at once", async ({ page }) => {
  test.setTimeout(300_000);
  api.limited = true;
  api.resetsAt = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
  await signIn(page, host);
  await page.getByRole("navigation").getByLabel("Agent", { exact: true }).selectOption({ label: `${PROFILE} · Claude Code` });
  await startConversation(page);

  await sendMessage(page, "far-off reset");
  await expect(page.locator(".timeline:visible .usage-limit-line")).toContainText(LIMIT_REACHED, { timeout: 120_000 });
  await waitForTurnToEnd(page);
  await expect(notice(page).filter({ visible: true })).toContainText("it resets at");
  await page.waitForTimeout(3_000);
  await expect(page.locator(".timeline:visible .message.user")).toHaveText(["far-off reset"]);
});

test("a limit the same turn's context compaction ran into waits for the reset too, though the compaction loses its rate_limit tag", async ({ page }) => {
  test.setTimeout(300_000);
  api.limited = false;
  api.resetsAt = Math.floor(Date.now() / 1000) + 3 * 60 * 60;
  api.contextTokens = AUTO_COMPACT_WINDOW - 1_000;
  await signIn(page, host);
  await page.getByRole("navigation").getByLabel("Agent", { exact: true }).selectOption({ label: `${PROFILE} · Claude Code` });
  await startConversation(page);

  await test.step("a turn whose answer reports the context past the auto-compact threshold ends normally", async () => {
    await sendMessage(page, "fill the context");
    await expect(lastAgentMessage(page)).toHaveText("Answered: fill the context", { timeout: 120_000 });
    await waitForTurnToEnd(page);
  });

  await test.step("the next turn compacts the context first, and the limit after it shows as a usage limit, not an error", async () => {
    api.refuseAfterCompaction = "task after the compaction";
    await sendMessage(page, "task after the compaction");
    await expect(page.locator(".timeline:visible")).toContainText("Compact conversation", { timeout: 180_000 });
    await expect(page.locator(".timeline:visible .usage-limit-line")).toContainText(LIMIT_REACHED, { timeout: 180_000 });
    await expect(page.locator(".timeline:visible .error-line")).toHaveCount(0);
    await expect(notice(page).filter({ visible: true })).toContainText("the agent continues by itself at");
    await waitForTurnToEnd(page);
  });
});

test("a limit that reaches the agent after its background subagent's own waits for the reset, though Claude Code ends the turn as if it ended normally", async ({ page }) => {
  test.setTimeout(300_000);
  api.limited = false;
  api.resetsAt = Math.floor(Date.now() / 1000) + 3 * 60 * 60;
  api.contextTokens = null;
  await signIn(page, host);
  await page.getByRole("navigation").getByLabel("Agent", { exact: true }).selectOption({ label: `${PROFILE} · Claude Code` });
  await startConversation(page);
  await turnOnYolo(page);

  await sendMessage(page, "LIMITED SUBAGENT look into the notes");
  await expect(page.locator(".timeline:visible .message.agent").last()).toHaveText("Answered:", { timeout: 120_000 });
  api.limitTheSubagent();
  await expect(page.locator(".timeline:visible .usage-limit-line")).toContainText(LIMIT_REACHED, { timeout: 120_000 });
  await expect(page.locator(".timeline:visible .error-line")).toHaveCount(0);
  await expect(notice(page).filter({ visible: true })).toContainText("the agent continues by itself at");
  await expect(page.locator(".timeline:visible .message.agent", { hasText: "You've hit your" })).toHaveCount(0);
  await waitForTurnToEnd(page);

  api.limited = false;
  await notice(page).filter({ visible: true }).getByRole("button", { name: "Continue now" }).click();
  await expect(notice(page)).toHaveCount(0);
  await expect(page.locator(".timeline:visible .message.user")).toHaveText(["LIMITED SUBAGENT look into the notes", CONTINUE], { timeout: 120_000 });
  await expect.poll(() => api.endedCommandsWaiting, { timeout: 120_000 }).toBe(1);
  api.answerEndedCommands();
  await waitForTurnToEnd(page);
  await expect(page.locator(".timeline:visible .usage-limit-line")).toHaveCount(1);
});

test("a limit that stops a handed-over task and its caller lets only the caller go on by itself, as it heard the task failed; the task goes on when you say so", async ({ page }) => {
  test.setTimeout(300_000);
  api.limited = true;
  api.resetsAt = Math.floor(Date.now() / 1000) + 3 * 60 * 60;
  const shownNotice = notice(page).filter({ visible: true });
  await signIn(page, host);
  await page.getByRole("navigation").getByLabel("Agent", { exact: true }).selectOption({ label: `${PROFILE} · Claude Code` });
  const callerId = await startConversation(page);

  const taskId = await handOver(callerId, "look for the callers");
  await expect(page.locator(".timeline:visible .message.user")).toContainText("The handed-over task failed", { timeout: 120_000 });
  await expect(shownNotice).toContainText("the agent continues by itself at", { timeout: 120_000 });

  await page.goto(`${host.origin}/#/c/${taskId}`);
  await expect(page.locator(".timeline:visible .usage-limit-line")).toContainText(LIMIT_REACHED);
  await expect(shownNotice).toContainText("it resets at");
  await host.restart();
  await reloadFromRestartedHost(page);
  await expect(shownNotice).toContainText("it resets at", { timeout: 60_000 });

  api.limited = false;
  await shownNotice.getByRole("button", { name: "Continue now" }).click();
  await expect(page.locator(".timeline:visible .message.user")).toHaveText(["look for the callers", CONTINUE], { timeout: 120_000 });
  await expect(lastAgentMessage(page)).toContainText("Answered: ", { timeout: 120_000 });
  await waitForTurnToEnd(page);
});

test("what a plugin queued for a handed-over task waits there once the limit stops it, rather than be sent into the limit, and follows when you say Continue now", async ({ page }) => {
  test.setTimeout(300_000);
  const TASK = "look for the slow tests";
  const REMINDER = "Say which test is the slowest.";
  const taskMessages = page.locator(".timeline:visible .message.user");
  const shownNotice = notice(page).filter({ visible: true });
  api.limited = false;
  api.resetsAt = Math.floor(Date.now() / 1000) + 3 * 60 * 60;
  await signIn(page, host);
  await page.getByRole("navigation").getByLabel("Agent", { exact: true }).selectOption({ label: `${PROFILE} · Claude Code` });
  const callerId = await startConversation(page);

  api.hold();
  const taskId = await handOver(callerId, TASK);
  await expect.poll(() => api.held, { timeout: 120_000 }).toContain(TASK);
  await page.goto(`${host.origin}/#/c/${taskId}`);
  await callCanvasTool(host, taskId, "remind_after_turn", { text: REMINDER });
  await expect(queued(page).filter({ visible: true })).toHaveText([REMINDER]);
  api.limited = true;
  api.answerHeld();
  await expect(shownNotice).toContainText("it resets at", { timeout: 120_000 });
  await host.restart();
  await reloadFromRestartedHost(page);
  await expect(shownNotice).toContainText("it resets at", { timeout: 60_000 });
  await expect(queued(page).filter({ visible: true })).toHaveText([REMINDER]);
  await expect(page.locator(".timeline:visible .usage-limit-line")).toHaveCount(1);
  expect(api.refused).not.toContain(REMINDER);

  api.limited = false;
  await shownNotice.getByRole("button", { name: "Continue now" }).click();
  await expect(taskMessages).toHaveText([TASK, CONTINUE, REMINDER], { timeout: 120_000 });
  await expect(lastAgentMessage(page)).toHaveText(`Answered: ${REMINDER}`, { timeout: 120_000 });
  await waitForTurnToEnd(page);
});
