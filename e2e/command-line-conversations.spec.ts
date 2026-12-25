import { expect, test, type Page } from "@playwright/test";
import { askedFromCommandLine } from "../host/command-line-asks.ts";
import { FakeClaudeApi, fakeClaudeEnvironment } from "./fake-claude-api.ts";
import { addWorkspace, sendMessage, signIn, waitForTurnToEnd } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

const api = new FakeClaudeApi();
const host = new TestHost({ environment: () => fakeClaudeEnvironment(api) });

test.beforeAll(async () => {
  api.limited = false;
  await api.start();
  await host.start();
});
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
  api.stop();
});

const run = (args: string[], input?: string) => host.startMirador(args, input).finished;
const conversationIdIn = (stderr: string) => /^Conversation (\S+)\. /m.exec(stderr)?.[1];
const whereToFindTheAnswer = (conversationId: string) => `Conversation ${conversationId}. If this command is cut off, mirador read ${conversationId} --reply gives the answer.\n`;
const answerTo = (task: string) => `Answered: ${askedFromCommandLine(task)}\n`;
const refused = (command: string, problem: string) => ({ exitCode: 1, stdout: "", stderr: `mirador ${command}: ${problem}\n` });

const messagesFromScripts = (page: Page) =>
  page.locator(".timeline:visible .timeline-entry", { has: page.locator(".author", { hasText: "From a script" }) }).locator(".message.user");
const pendingPermission = (page: Page) => page.locator(".timeline:visible .permission.pending");

test("an agent elsewhere lists, reads and asks conversations with the mirador command", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const task = "Count the files\nof the project";
  let conversationId = "";

  await test.step("a task on stdin starts a conversation, and only its answer is printed on stdout", async () => {
    const asked = await run(["ask", "--workspace", "project"], `${task}\n`);
    conversationId = conversationIdIn(asked.stderr)!;
    expect(asked).toEqual({ exitCode: 0, stdout: answerTo(task), stderr: whereToFindTheAnswer(conversationId) });
    await page.goto(`${host.origin}/#/c/${conversationId}`);
    await expect(page.locator(".chat-header:visible h2")).toHaveText("Count the files");
    await expect(messagesFromScripts(page)).toContainText("of the project");
  });

  await test.step("an idle conversation takes the next task", async () => {
    const asked = await run(["ask", "--conversation", conversationId, "PONG"]);
    expect(asked).toEqual({ exitCode: 0, stdout: answerTo("PONG"), stderr: whereToFindTheAnswer(conversationId) });
    await expect(messagesFromScripts(page)).toHaveCount(2);
    await waitForTurnToEnd(page);
  });

  await test.step("a conversation at work is not asked", async () => {
    api.holdMatching("Wait here");
    await sendMessage(page, "Wait here");
    await expect.poll(() => api.held).toContain("Wait here");
    expect(await run(["ask", "--conversation", conversationId, "PONG"])).toEqual(
      refused("ask", `Conversation ${conversationId} is working now; try again when it is done, or start a new one with --workspace.`),
    );
    api.answerMatching("Wait here");
    await waitForTurnToEnd(page);
  });

  await test.step("nor is one that waits for a permission, which the list shows", async () => {
    await sendMessage(page, "RUN touch permission.txt");
    await expect(pendingPermission(page)).toBeVisible();
    expect(await run(["ask", "--conversation", conversationId, "PONG"])).toEqual(refused("ask", `Conversation ${conversationId} waits for you: answer it in Mirador first.`));
    expect((await run(["conversations"])).stdout).toMatch(new RegExp(`^${conversationId}\\s+Count the files\\s+project\\s.*\\sneeds you\\s`, "m"));
    await pendingPermission(page).locator("button.option-allow_once").click();
    await waitForTurnToEnd(page);
  });

  await test.step("the list and the text of a conversation", async () => {
    const row = new RegExp(`^${conversationId}\\s+Count the files\\s+project\\s.*\\sidle\\s+\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$`, "m");
    for (const args of [[], ["--workspace", host.projectDir], ["--search", "of the project"]]) {
      expect((await run(["conversations", ...args])).stdout, args.join(" ")).toMatch(row);
    }
    expect((await run(["conversations", "--search", "nowhere to be found"])).stdout).toBe("No conversation matches.\n");
    const read = await run(["read", conversationId]);
    expect(read.exitCode).toBe(0);
    expect(read.stdout.startsWith(`Count the files (idle)\n\nUser: ${askedFromCommandLine(task)}\n\nAssistant: ${answerTo(task)}`)).toBe(true);
    expect(read.stdout).toContain("User: Wait here\n\nAssistant: Answered: Wait here");
  });

  await test.step("an ask that needs a permission says what it waits for, then prints the answer", async () => {
    api.callsWhenSaid.set("Make the marker", 'CALL Bash {"command":"touch asked.txt","description":"Make a marker"}\nTHEN The marker is there.');
    const asking = host.startMirador(["ask", "--workspace", "project", "Make the marker"]);
    await expect.poll(asking.stderrSoFar).toContain("It waits for you in Mirador: a permission request.\n");
    await page.goto(`${host.origin}/#/c/${conversationIdIn(asking.stderrSoFar())}`);
    await pendingPermission(page).locator("button.option-allow_once").click();
    const asked = await asking.finished;
    expect(asked.stdout).toBe("The marker is there.\n");
    expect(asked.stderr.match(/It waits for you/g)).toHaveLength(1);
    expect(asked.exitCode).toBe(0);
  });

  await test.step("a command cut off leaves the work going, and read --reply gets the answer", async () => {
    const slow = askedFromCommandLine("Take your time");
    api.holdMatching(slow);
    const asking = host.startMirador(["ask", "--workspace", "project", "--title", "Slow one", "Take your time"]);
    await expect.poll(() => api.held).toContain(slow);
    await expect.poll(() => conversationIdIn(asking.stderrSoFar())).toBeTruthy();
    const slowId = conversationIdIn(asking.stderrSoFar())!;
    asking.kill();
    await asking.finished;
    expect((await run(["conversations"])).stdout).toMatch(new RegExp(`^${slowId}\\s+Slow one\\s.*\\sworking\\s`, "m"));
    const reading = run(["read", slowId, "--reply"]);
    api.answerMatching(slow);
    expect(await reading).toEqual({ exitCode: 0, stdout: answerTo("Take your time"), stderr: "" });
  });

  await test.step("what can't be done says why", async () => {
    expect(await run(["ask", "--workspace", "nowhere", "PONG"])).toEqual(refused("ask", "There is no workspace nowhere; the workspaces are project."));
    expect(await run(["read", "no-such-conversation"])).toEqual(refused("read", "There is no conversation no-such-conversation in this Mirador."));
    expect(await run(["ask", "--workspace", "project"], "x".repeat(64 * 1024))).toEqual(refused("ask", "The task is too long: at most 64 KB, with what goes with it."));
    expect((await run(["ask", "PONG"])).exitCode).toBe(2);
    expect((await run(["ask", "--workspace", "project"], "\n")).exitCode).toBe(2);
  });
});
