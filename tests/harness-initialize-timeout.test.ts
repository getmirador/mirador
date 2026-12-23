import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessProcess, type HarnessSpec } from "../host/acp/harness.ts";
import { englishAgentGone } from "../shared/host-problems.ts";

const silentAgent = `process.stdin.resume();`;

const refusingAgent = `
process.stdin.on("data", (chunk) => {
  for (const line of chunk.toString().split("\\n")) {
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "no thanks" } }) + "\\n");
  }
});
process.stdin.resume();
`;

const answeringAgent = `
process.stdin.on("data", (chunk) => {
  for (const line of chunk.toString().split("\\n")) {
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: request.params.protocolVersion, agentCapabilities: {} } }) + "\\n");
  }
});
process.stdin.resume();
`;

/** Writes down each of its starts in `startsFile`, and exits with 1 at the first `exitsAtFirst` of them. */
const agentExitingAtFirst = (startsFile: string, exitsAtFirst: number) => `
const { appendFileSync, readFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(startsFile)}, "start\\n");
if (readFileSync(${JSON.stringify(startsFile)}, "utf8").trim().split("\\n").length <= ${exitsAtFirst}) process.exit(1);
${answeringAgent}`;

const newStartsFile = () => join(mkdtempSync(join(tmpdir(), "mirador-harness-starts-")), "starts");
const startsIn = (file: string) => readFileSync(file, "utf8").trim().split("\n").length;

function harnessRunning(agentSource: string, { initializeTimeoutMs = 10_000, ...spec }: Partial<HarnessSpec> & { initializeTimeoutMs?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "mirador-harness-initialize-"));
  const script = join(directory, "agent.js");
  writeFileSync(script, agentSource);
  const exits: string[] = [];
  const harness = new HarnessProcess(
    { id: "opencode", label: "Test", logName: "test", command: [process.execPath, script], environment: {}, prelaunch: "", startsOneAtATime: false, ...spec },
    { onSessionUpdate: () => {}, onPermissionRequest: async () => ({ outcome: { outcome: "cancelled" } } as never), onElicitationRequest: async () => ({ action: "cancel" }), onExit: (_harness, reason) => void exits.push(englishAgentGone(reason)) },
    directory,
    initializeTimeoutMs,
  );
  return { harness, exits };
}

async function until(condition: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

describe("HarnessProcess.start", () => {
  test("gives up on an agent that never answers initialize, and stops its process", async () => {
    const { harness, exits } = harnessRunning(silentAgent, { initializeTimeoutMs: 300 });
    await expect(harness.start()).rejects.toThrow("The Test agent process did not answer within 0.3 s of starting.");
    expect(exits).toEqual(["did not answer within 0.3 s of starting"]);
  }, 15_000);

  test("lets the next agent of a kind that starts one at a time start once a stalled one gives up", async () => {
    const stalled = harnessRunning(silentAgent, { startsOneAtATime: true, initializeTimeoutMs: 300 });
    const next = harnessRunning(answeringAgent, { startsOneAtATime: true });
    const stalledStart = expect(stalled.harness.start()).rejects.toThrow("did not answer");
    await expect(next.harness.start()).resolves.toMatchObject({ agentCapabilities: {} });
    await stalledStart;
    await next.harness.stop({ kind: "stopped" });
  }, 15_000);

  test("stops the agent's process when it refuses initialize, saying it could not start", async () => {
    const { harness, exits } = harnessRunning(refusingAgent);
    await expect(harness.start()).rejects.toThrow("no thanks");
    await until(() => exits.length > 0);
    expect(exits).toEqual(["could not start: no thanks"]);
  }, 15_000);

  test("starts an agent of a kind that shares a database once more when it exits as it starts, and tells of no exit", async () => {
    const starts = newStartsFile();
    const { harness, exits } = harnessRunning(agentExitingAtFirst(starts, 1), { startsOneAtATime: true });
    await expect(harness.start()).resolves.toMatchObject({ agentCapabilities: {} });
    expect(startsIn(starts)).toBe(2);
    expect(exits).toEqual([]);
    await harness.stop({ kind: "stopped" });
    expect(exits).toEqual(["was stopped"]);
  }, 15_000);

  test("gives up on one that exits again, and tells of its exit once", async () => {
    const starts = newStartsFile();
    const { harness, exits } = harnessRunning(agentExitingAtFirst(starts, 5), { startsOneAtATime: true });
    await expect(harness.start()).rejects.toThrow("exited with 1");
    expect(startsIn(starts)).toBe(2);
    expect(exits).toEqual(["exited with 1"]);
  }, 15_000);

  test("starts any other agent just once", async () => {
    const starts = newStartsFile();
    const { harness, exits } = harnessRunning(agentExitingAtFirst(starts, 1));
    await expect(harness.start()).rejects.toThrow("exited with 1");
    expect(startsIn(starts)).toBe(1);
    expect(exits).toEqual(["exited with 1"]);
  }, 15_000);
});
