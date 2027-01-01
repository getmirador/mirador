import { spawn } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { agentEnvironment } from "../host/acp/environment.ts";
import { applyEnvironment, parseEnvironment } from "../shared/profile-environment.ts";
import { FakeClaudeApi, subscriptionEnvironment } from "./fake-claude-api.ts";
import { addWorkspace, chooseFromConversationMore, clickWorkspaceButton, confirmFork, createProfile, lastAgentMessage, sendMessage, signIn, waitForTurnToEnd } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

const DAY = 24 * 60 * 60_000;
const host = new TestHost();
const api = new FakeClaudeApi();
const environment = () => `${subscriptionEnvironment(api)}\nENABLE_TOOL_SEARCH=false`;
const bundledClaude = join(dirname(createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`)), "claude");

const midnightOn = (date: Date) => `0 0 ${date.getDate()} ${date.getMonth() + 1} *`;
const recurringFarOff = midnightOn(new Date(Date.now() + 150 * DAY));
const oneShotOfYesterday = midnightOn(new Date(Date.now() - DAY));

test.beforeAll(async () => {
  api.limited = false;
  await api.start();
  writeFileSync(join(api.claudeConfigDir, "settings.json"), JSON.stringify({ permissions: { allow: ["CronCreate", "CronList"] } }));
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
  api.stop();
});

async function takeTurnInTerminal(prompt: string) {
  const env = applyEnvironment(agentEnvironment(), parseEnvironment(environment()));
  const claude = spawn(bundledClaude, ["-p", prompt], { cwd: host.projectDirInTerminal, env, stdio: "ignore" });
  await new Promise((resolve) => claude.once("exit", resolve));
}

/** Moves the only session's records back in time, as if its turns had been taken that long ago. */
function ageTheSession(byMs: number) {
  const projects = join(api.claudeConfigDir, "projects");
  const transcripts = readdirSync(projects, { recursive: true }).map(String).filter((name) => name.endsWith(".jsonl"));
  expect(transcripts).toHaveLength(1);
  const transcript = join(projects, transcripts[0]!);
  const aged = readFileSync(transcript, "utf8").replace(/"timestamp":"([^"]+)"/g, (_, timestamp: string) => `"timestamp":"${new Date(Date.parse(timestamp) - byMs).toISOString()}"`);
  writeFileSync(transcript, aged);
}

const openConversationId = (page: Page) => page.url().match(/#\/c\/(.+)$/)![1]!;
const dotOfOpenConversation = (page: Page) => page.locator(`li[data-reorder-id="${openConversationId(page)}"] .dot`).first();

async function reloadAgent(page: Page) {
  const composer = page.locator(".composer:visible textarea");
  await composer.fill("/reload");
  await composer.press("Enter");
  await expect(page.locator(".timeline:visible .notice-line", { hasText: "Agent reloaded" })).toHaveCount(1);
  await waitForTurnToEnd(page);
}

test("a session continued from a terminal shows the jobs it still has, and not a one-shot that ran before", async ({ page }) => {
  test.setTimeout(180_000);
  await takeTurnInTerminal(
    [
      `CALL CronCreate ${JSON.stringify({ cron: recurringFarOff, prompt: "tick", recurring: true })}`,
      `CALL CronCreate ${JSON.stringify({ cron: oneShotOfYesterday, prompt: "remind", recurring: false })}`,
    ].join("\n"),
  );
  ageTheSession(3 * DAY);

  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, "terminal api", environment());
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "terminal api · Claude Code" });
  const onlyTheRecurringJob = `Waiting for a scheduled task (${recurringFarOff}): the agent wakes by itself.`;

  await test.step("as soon as it is continued", async () => {
    await clickWorkspaceButton(page.locator(".workspace"), "Continue a session…");
    await page.getByRole("dialog", { name: "Continue a session" }).locator(".session-list li").first().getByRole("button", { name: "Continue" }).click();
    await expect(page.locator(".timeline:visible")).toContainText("Scheduled one-shot task", { timeout: 30_000 });
    await expect(dotOfOpenConversation(page)).toHaveAttribute("data-hint", onlyTheRecurringJob);
  });

  await test.step("and once its agent is reloaded, which is what Claude Code has armed too", async () => {
    await reloadAgent(page);
    await expect(dotOfOpenConversation(page)).toHaveAttribute("data-hint", onlyTheRecurringJob);
    await sendMessage(page, "CALL CronList {}");
    await waitForTurnToEnd(page);
    await expect(lastAgentMessage(page)).toContainText(recurringFarOff);
    await expect(lastAgentMessage(page)).not.toContainText("one-shot");
    await expect(dotOfOpenConversation(page)).toHaveAttribute("data-hint", onlyTheRecurringJob);
  });

  await test.step("while a fork has none of them, as they run in the session it was forked from", async () => {
    await chooseFromConversationMore(page, "Fork");
    await confirmFork(page);
    await expect(page.locator(".chat-header:visible h2")).toContainText("Fork: ");
    await waitForTurnToEnd(page);
    await expect(dotOfOpenConversation(page)).toHaveClass(/status-idle/);
    await sendMessage(page, "Go on in the fork");
    await waitForTurnToEnd(page);
    await reloadAgent(page);
    await expect(dotOfOpenConversation(page)).toHaveClass(/status-idle/);
    await sendMessage(page, "CALL CronList {}");
    await waitForTurnToEnd(page);
    await expect(lastAgentMessage(page)).toContainText("No scheduled jobs.");
  });
});
