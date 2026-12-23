import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessProcess } from "../host/acp/harness.ts";
import type { HarnessId } from "../shared/model.ts";

const directory = mkdtempSync(join(tmpdir(), "mirador-harness-late-tools-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const hello = [{ type: "text" as const, text: "hello" }];
const longWork = [{ type: "text" as const, text: "work until stopped" }];
const LATE_OPENCODE = "2.2.5";

/**
 * Notes what it receives, and answers a prompt at once, or, for long work, once it is cancelled; a cancel with no prompt
 * before it is lost, as in opencode.
 */
const agentOfVersion = (version: string, notes: string) => `
const { appendFileSync } = require("node:fs");
const working = new Map();
let opened = 0;
const answer = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
process.stdin.on("data", (chunk) => {
  for (const line of chunk.toString().split("\\n").filter((line) => line.trim())) {
    const { id, method, params } = JSON.parse(line);
    appendFileSync(${JSON.stringify(notes)}, method + "\\n");
    if (method === "initialize") answer(id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [], agentInfo: { name: "Agent", version: ${JSON.stringify(version)} } });
    else if (method === "session/new" || method === "session/fork") answer(id, { sessionId: "session-" + ++opened });
    else if (method === "session/set_config_option") answer(id, { configOptions: [] });
    else if (method === "session/cancel") working.has(params.sessionId) && answer(working.get(params.sessionId), { stopReason: "cancelled" });
    else if (method !== "session/prompt") answer(id, {});
    else if (params.prompt[0].text === "hello") answer(id, { stopReason: "end_turn" });
    else working.set(params.sessionId, id);
  }
});
`;

let agentsMade = 0;

async function startedAgent(id: HarnessId, version: string) {
  const script = join(directory, `agent-${++agentsMade}.js`);
  const notes = `${script}.notes`;
  writeFileSync(script, agentOfVersion(version, notes));
  const harness = new HarnessProcess(
    { id, label: "Test", logName: "test", command: [process.execPath, script], environment: {}, prelaunch: "", startsOneAtATime: false },
    { onSessionUpdate: () => {}, onPermissionRequest: async () => ({ outcome: { outcome: "cancelled" } }), onElicitationRequest: async () => ({ action: "cancel" }), onExit: () => {} },
    directory,
  );
  await harness.start();
  return { harness, received: () => readFileSync(notes, "utf8").trim().split("\n") };
}

type Agent = Awaited<ReturnType<typeof startedAgent>>;

const folder = { cwd: directory, mcpServers: [] };
const openings: Record<string, (harness: HarnessProcess) => Promise<string>> = {
  newSession: async (harness) => (await harness.newSession(folder)).sessionId,
  forkSession: async (harness) => (await harness.forkSession({ ...folder, sessionId: "origin" })).sessionId,
  resumeSession: (harness) => harness.resumeSession({ ...folder, sessionId: "earlier" }).then(() => "earlier"),
  loadSession: (harness) => harness.loadSession({ ...folder, sessionId: "earlier" }).then(() => "earlier"),
};
const opened = openings.newSession!;

/** Whether a request made right after the prompt reaches the agent before it. */
async function promptWaits({ harness, received }: Agent, sessionId: string) {
  const answered = harness.prompt(sessionId, hello);
  await harness.setConfigOption(sessionId, "effort", "high");
  await answered;
  return received().at(-1) === "session/prompt";
}

const stopped = { kind: "stopped" } as const;

describe("the first prompt of a session waits until the agent offers the canvas tools", () => {
  for (const [opening, open] of Object.entries(openings)) {
    test(`with an opencode that offers them late, once, after ${opening}`, async () => {
      const agent = await startedAgent("opencode", LATE_OPENCODE);
      const openedAfter = performance.now();
      const sessionId = await open(agent.harness);
      expect(await promptWaits(agent, sessionId)).toBe(true);
      expect(performance.now() - openedAfter).toBeGreaterThan(950);
      expect(await promptWaits(agent, sessionId)).toBe(false);
      await agent.harness.stop(stopped);
    }, 15_000);
  }

  for (const [id, version, waits] of [
    ["opencode", "2.2.6", false],
    ["claude", "2.0.27", false],
    ["opencode", "a build of one's own", true],
  ] as const) {
    test(`${waits ? "also" : "not"} with ${id} ${version}`, async () => {
      const agent = await startedAgent(id, version);
      expect(await promptWaits(agent, await opened(agent.harness))).toBe(waits);
      await agent.harness.stop(stopped);
    }, 15_000);
  }

  test("a session that opens leaves the prompts and stops of the others alone", async () => {
    const agent = await startedAgent("opencode", LATE_OPENCODE);
    const first = await opened(agent.harness);
    await promptWaits(agent, first);
    const turn = agent.harness.prompt(first, longWork);
    const second = await opened(agent.harness);
    const secondAnswered = agent.harness.prompt(second, hello);
    await agent.harness.cancel(first);
    expect((await turn).stopReason).toBe("cancelled");
    await secondAnswered;
    expect(agent.received().slice(-2)).toEqual(["session/cancel", "session/prompt"]);
    await agent.harness.stop(stopped);
  }, 15_000);

  test("a stop while it waits still ends the turn", async () => {
    const { harness } = await startedAgent("opencode", LATE_OPENCODE);
    const sessionId = await opened(harness);
    const turn = harness.prompt(sessionId, longWork);
    await harness.cancel(sessionId);
    expect((await turn).stopReason).toBe("cancelled");
    await harness.stop(stopped);
  }, 15_000);

  test("a prompt and a stop whose agent goes away while they wait don't reach the one started after it", async () => {
    const { harness, received } = await startedAgent("opencode", LATE_OPENCODE);
    const sessionId = await opened(harness);
    const turn = harness.prompt(sessionId, longWork).then(() => "answered", () => "failed");
    const stop = harness.cancel(sessionId).catch(() => {});
    await harness.stop(stopped);
    await harness.start();
    expect(await turn).toBe("failed");
    await stop;
    await opened(harness);
    expect(received()).toEqual(["initialize", "session/new", "initialize", "session/new"]);
    await harness.stop(stopped);
  }, 15_000);
});
