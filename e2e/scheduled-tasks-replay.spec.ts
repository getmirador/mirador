import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { addWorkspace, clickWorkspaceButton, createProfile, signIn } from "./helpers.ts";
import { TestHost, writeBunProgram } from "./test-host.ts";

const host = new TestHost({ fakePrograms: true });
const historyFile = join(host.root, "history.json");

/** A CronCreate call as Claude Code replays it from a session's records: named, then its input, then its result. */
const replayedCronCreate = (id: string, jobId: string) => [
  { sessionUpdate: "tool_call", toolCallId: id, title: "CronCreate", kind: "other", status: "pending", _meta: { claudeCode: { toolName: "CronCreate" } } },
  { sessionUpdate: "tool_call_update", toolCallId: id, rawInput: { cron: "*/3 * * * *", prompt: "tick", recurring: true }, _meta: { claudeCode: { toolName: "CronCreate" } } },
  {
    sessionUpdate: "tool_call_update",
    toolCallId: id,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: `Scheduled recurring job ${jobId} (Every 3 minutes). Session-only (not written to disk, dies when Claude exits). Auto-expires after 30 days.` } }],
    _meta: { claudeCode: { toolName: "CronCreate" } },
  },
];

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  writeBunProgram(host.fakeProgramsDir, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"), {
    FAKE_ACP_PROMPTS: join(host.root, "prompts"),
    FAKE_ACP_HISTORY: historyFile,
  });
  await host.start();
  writeFileSync(
    historyFile,
    JSON.stringify({
      sessionId: "terminal-session",
      title: "Cron work from a terminal",
      cwd: host.projectDirInTerminal,
      updates: [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Check the build every 3 minutes" } },
        ...replayedCronCreate("t1", "feed0001"),
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Watching the build." } },
      ],
    }),
  );
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

test("continuing a session started elsewhere arms nothing from its history, whose jobs' age the replay does not tell", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const profiles = await createProfile(page, "replayer", "", "", "opencode");
  await profiles.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "replayer · opencode" });

  await clickWorkspaceButton(page.locator(".workspace"), "Continue a session…");
  const dialog = page.getByRole("dialog", { name: "Continue a session" });
  await dialog.locator(".session-list li", { hasText: "Cron work from a terminal" }).getByRole("button", { name: "Continue" }).click();
  await expect(page.locator(".timeline")).toContainText("Watching the build.", { timeout: 30_000 });

  const conversationId = page.url().match(/#\/c\/(.+)$/)![1]!;
  const dot = page.locator(`li[data-reorder-id="${conversationId}"] .dot`).first();
  await expect(dot).toHaveClass(/status-idle/);
  await expect(dot).not.toHaveClass(/waiting-on-job/);
});
