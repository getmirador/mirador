import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { addWorkspace, conversationSettings, createProfile, sendMessage, signIn, signInWithWorkspace, startConversation, waitForTurnToEnd } from "./helpers.ts";
import { TestHost, writeBunProgram } from "./test-host.ts";

const host = new TestHost({ fakePrograms: true });
const promptsFile = (agent: string) => join(host.root, `${agent}-prompts`);
const promptsTo = (agent: string) => (existsSync(promptsFile(agent)) ? readFileSync(promptsFile(agent), "utf8") : "");
const RESULT = "the plan says heliotrope";
/** Reports a file it read with its text, and then waits for a file that never comes. */
const heldRequest = `RUN TOOLS ${JSON.stringify([
  { title: "Read the-plan", kind: "read", rawInput: {}, content: [{ type: "content", content: { type: "text", text: RESULT } }], thenWaitFor: join(host.root, "never-there") },
])}`;

test.beforeAll(async () => {
  for (const [program, agent] of [["opencode", "opencode"], ["vibe-acp", "vibe"]] as const)
    writeBunProgram(host.fakeProgramsDir, program, join(import.meta.dirname, "fake-acp-agent.ts"), { FAKE_ACP_PROMPTS: promptsFile(agent) });
  await host.start();
});

test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

test("a conversation moved to Mistral Vibe in the middle of a turn goes on there without its request again, and hears what the turn had found", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  for (const [name, agent] of [["before", "opencode"], ["after", "Mistral Vibe"]] as const) {
    const profiles = await createProfile(page, name, "", "", agent);
    await profiles.getByRole("button", { name: "Close" }).click();
  }
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "before · opencode" });
  await startConversation(page, { withModels: false });
  await sendMessage(page, heldRequest);
  await expect(page.locator(".timeline:visible .tool")).toHaveCount(1);

  await (await conversationSettings(page)).getByLabel("Profile", { exact: true }).selectOption({ label: "after · Mistral Vibe" });
  await expect(page.locator(".timeline:visible .message.user").last()).toHaveText("Continue where you left off.", { timeout: 60_000 });
  await waitForTurnToEnd(page);

  await expect(page.locator(".timeline:visible .message.user")).toHaveText([heldRequest, "Continue where you left off."]);
  const heard = promptsTo("vibe");
  expect(heard.split(heldRequest), "the request is only in the conversation handed over").toHaveLength(2);
  expect(heard).toContain(`User: ${heldRequest}`);
  expect(heard).toContain(`(tool: Read the-plan)\n${RESULT}`);
  expect(heard.indexOf("</mirador-handover>")).toBeLessThan(heard.lastIndexOf("Continue where you left off."));
});

test("a turn stopped by a switch to a profile whose agent cannot resume the session goes on there in a fresh one", async ({ page }) => {
  await signInWithWorkspace(page, host);
  for (const [name, environment] of [["holding", ""], ["forgetful", "FAKE_ACP_RESUME_FAILS=1"]] as const) {
    const profiles = await createProfile(page, name, environment, "", "opencode");
    await profiles.getByRole("button", { name: "Close" }).click();
  }
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: "holding · opencode" });
  await startConversation(page, { withModels: false });
  await sendMessage(page, heldRequest);
  await expect(page.locator(".timeline:visible .tool")).toHaveCount(1);

  await (await conversationSettings(page)).getByLabel("Profile", { exact: true }).selectOption({ label: "forgetful" });
  await expect(page.locator(".timeline:visible")).toContainText("Could not resume the previous agent session", { timeout: 60_000 });
  await expect(page.locator(".timeline:visible .message.user")).toHaveText([heldRequest, "Continue where you left off."], { timeout: 60_000 });
  await waitForTurnToEnd(page);
  expect(promptsTo("opencode")).toContain(`(tool: Read the-plan)\n${RESULT}`);
});
