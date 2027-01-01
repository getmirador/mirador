import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { addWorkspace, createProfile, sendMessage, signIn, startConversation, waitForTurnToEnd } from "./helpers.ts";
import { TestHost, writeBunProgram } from "./test-host.ts";

const host = new TestHost({ fakePrograms: true });

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  writeBunProgram(host.fakeProgramsDir, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"), {
    FAKE_ACP_PROMPTS: join(host.root, "prompts"),
    FAKE_ACP_LOG: join(host.root, "agent-log"),
    FAKE_ACP_TASK_OUTPUT_DIR: host.root,
    FAKE_ACP_RESUMES: "1",
  });
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

test("a conversation whose agent armed a cron job or a wakeup pulses in the sidebar while it idles, and more while a fire runs", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, "scheduler", "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "scheduler · opencode" });
  const conversationId = await startConversation(page, { withModels: false });
  const dot = page.locator(`li[data-reorder-id="${conversationId}"] .dot`).first();
  const schedule = async (command: string) => {
    await sendMessage(page, `SCHEDULE ${command}`);
    await waitForTurnToEnd(page);
  };

  await test.step("nothing armed: the dot is the idle ring", async () => {
    await expect(dot).toHaveClass(/status-idle/);
  });

  await test.step("a recurring job the agent armed shows as a pulsing ring that says what it waits for", async () => {
    await schedule("CRON abc12345 Every 3 minutes");
    await expect(dot).toHaveClass(/waiting-on-job/);
    await expect(dot).toHaveAttribute("data-hint", "Waiting for a scheduled task (Every 3 minutes): the agent wakes by itself.");
    await expect(dot).toHaveCSS("animation-name", "pulse");
  });

  await test.step("while a fire's turn runs, the dot is the working one, and back to the ring once it ends, as the job is still armed", async () => {
    await schedule("FIRE");
    await expect(dot).toHaveClass(/status-running/);
    await expect(dot).toHaveAttribute("data-hint", "Working in the background: A scheduled task fired.");
    await expect(dot).toHaveClass(/waiting-on-job/, { timeout: 15_000 });
    await expect(dot).toHaveAttribute("data-hint", /Every 3 minutes/);
  });

  await test.step("reloading the agent keeps the ring, as Claude Code gives a resumed session back its jobs", async () => {
    const composer = page.locator(".composer:visible textarea");
    await composer.fill("/reload");
    await composer.press("Enter");
    await expect(page.locator(".timeline:visible .notice-line", { hasText: "Agent reloaded" })).toHaveCount(1);
    await waitForTurnToEnd(page);
    await expect(dot).toHaveClass(/waiting-on-job/);
    await expect(dot).toHaveAttribute("data-hint", /Every 3 minutes/);
  });

  await test.step("deleting the job puts the idle ring back", async () => {
    await schedule("DELETE abc12345");
    await expect(dot).toHaveClass(/status-idle/);
    await expect(dot).not.toHaveClass(/waiting-on-job/);
  });

  await test.step("a one-shot job says when it runs, not its cron expression", async () => {
    await schedule("ONESHOT 3ffcc131 17 9 2 2 *");
    await expect(dot).toHaveAttribute("data-hint", /^Waiting for a scheduled task at Feb 2 09:17: the agent wakes by itself\.$/);
    await schedule("DELETE 3ffcc131");
    await expect(dot).toHaveClass(/status-idle/);
  });

  await test.step("a wakeup shows its time, and a second one replaces it, as Claude Code keeps one pending (its delay is 60 seconds at least)", async () => {
    await schedule("WAKEUP 60");
    await expect(dot).toHaveClass(/waiting-on-job/);
    await expect(dot).toHaveAttribute("data-hint", /^Waiting for a scheduled wakeup at .+: the agent carries on then\.$/);
    await schedule("WAKEUP 600");
    await expect(dot).toHaveAttribute("data-hint", /^Waiting for a scheduled wakeup at [^\n]+$/);
  });

  await test.step("a shell left running in the background shows the slow ring, not the pulse of a turn", async () => {
    await sendMessage(page, "ASYNC TASK");
    await waitForTurnToEnd(page);
    await expect(dot).toHaveClass(/waiting-on-job/);
    await expect(dot).toHaveAttribute("data-hint", "Working in the background: sleep 30");
  });

  await test.step("an agent that dies takes what it armed and what it ran with it", async () => {
    await schedule("CRON dead0001 Every 3 minutes");
    await expect(dot).toHaveClass(/waiting-on-job/);
    await sendMessage(page, "CRASH now");
    await expect(page.locator(".timeline .error-line")).toHaveText(/agent process exited with 1/, { timeout: 30_000 });
    await expect(dot).toHaveClass(/status-idle/);
    await expect(dot).not.toHaveClass(/waiting-on-job/);
  });
});
