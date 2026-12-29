import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { HarnessProcess } from "../host/acp/harness.ts";
import { opencodeSessionOnModel } from "../host/acp/rooms-workspace-opencode.ts";
import type { HarnessId } from "../shared/model.ts";

const directory = mkdtempSync(join(tmpdir(), "mirador-harness-late-models-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const modelsListing = (...models: string[]): SessionConfigOption[] => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: models[0]!, options: models.map((value) => ({ value, name: value })) },
];
const ITS_OWN = modelsListing("opencode/free");
const WITH_THE_USERS = modelsListing("corp/fast", "opencode/free");
const offersCorpFast = (options: SessionConfigOption[]) => JSON.stringify(options).includes("corp/fast");

/** Opens a session with its own models alone, as opencode does while it loads the user's providers, lists theirs a moment later, and exits when told to. */
const agentListingModelsLate = `
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
process.stdin.on("data", (chunk) => {
  for (const line of chunk.toString().split("\\n").filter((line) => line.trim())) {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    if (method === "session/prompt") process.exit(1);
    if (method !== "session/new") continue;
    send({ id, result: { sessionId: "s1", configOptions: ${JSON.stringify(ITS_OWN)} } });
    const update = { sessionUpdate: "config_option_update", configOptions: ${JSON.stringify(WITH_THE_USERS)} };
    if (!params.cwd.endsWith("never")) setTimeout(() => send({ method: "session/update", params: { sessionId: "s1", update } }), 200);
  }
});
`;

async function openedOn(id: HarnessId, folder = directory) {
  const script = join(directory, "agent.js");
  writeFileSync(script, agentListingModelsLate);
  const harness = new HarnessProcess(
    { id, label: "Test", logName: "test", command: [process.execPath, script], environment: {}, prelaunch: "", startsOneAtATime: false },
    { onSessionUpdate: () => {}, onPermissionRequest: async () => ({ outcome: { outcome: "cancelled" } }), onElicitationRequest: async () => ({ action: "cancel" }), onExit: () => {} },
    directory,
  );
  await harness.start();
  const session = await harness.newSession({ cwd: folder, mcpServers: [] });
  return { harness, session, options: session.configOptions! };
}

describe("a session of an opencode that is still loading the user's providers", () => {
  test("offers their models once they are in, also when asked after that", async () => {
    const { harness, options } = await openedOn("opencode");
    expect(offersCorpFast(options)).toBe(false);
    expect(await harness.optionsOnceOffering("s1", options, offersCorpFast)).toEqual(WITH_THE_USERS);
    expect(await harness.optionsOnceOffering("s1", options, offersCorpFast)).toEqual(WITH_THE_USERS);
    await harness.stop({ kind: "stopped" });
  });

  test("keeps the options it has when the model never comes, or its process goes away", async () => {
    const { harness, options } = await openedOn("opencode", join(directory, "never"));
    expect(await harness.optionsOnceOffering("s1", options, offersCorpFast, 50)).toEqual(ITS_OWN);
    const afterFirst = Date.now();
    for (let attempt = 1; attempt < 20; attempt++) {
      expect(await harness.optionsOnceOffering("s1", options, offersCorpFast, 50)).toEqual(ITS_OWN);
    }
    expect(Date.now() - afterFirst).toBeLessThan(2_000);
    const waiting = harness.optionsOnceOffering("s1", options, offersCorpFast);
    await harness.prompt("s1", []).catch(() => {});
    expect(await waiting).toEqual(ITS_OWN);
  });

  test("stops waiting as soon as the session is closed", async () => {
    const { harness, options } = await openedOn("opencode", join(directory, "never"));
    const waiting = harness.optionsOnceOffering("s1", options, offersCorpFast);
    await harness.closeSession("s1");
    expect(await waiting).toEqual(ITS_OWN);
    const afterClose = Date.now();
    expect(await harness.optionsOnceOffering("s1", options, offersCorpFast)).toEqual(ITS_OWN);
    expect(Date.now() - afterClose).toBeLessThan(2_000);
    await harness.stop({ kind: "stopped" });
  });

  test("is taken for a room's workspace once it offers the configured model, and refused only when it never does", async () => {
    const { harness, session } = await openedOn("opencode");
    expect((await opencodeSessionOnModel(harness, "s1", session, "corp/fast")).configOptions).toEqual(WITH_THE_USERS);
    const neverOffering = { optionsOnceOffering: async (_sessionId: string, options: SessionConfigOption[]) => options };
    const refused = await opencodeSessionOnModel(neverOffering, "s1", session, "corp/fast").catch((error: Error) => error.message);
    expect(refused).toContain("refusing to fall back");
    await harness.stop({ kind: "stopped" });
  });
});

test("another agent's session isn't waited for", async () => {
  const { harness, options } = await openedOn("pi");
  expect(await harness.optionsOnceOffering("s1", options, offersCorpFast)).toEqual(ITS_OWN);
  await harness.stop({ kind: "stopped" });
});
