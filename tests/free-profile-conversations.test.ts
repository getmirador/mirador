import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { loadConfig } from "../host/config.ts";
import { ConversationService } from "../host/conversations.ts";
import { FREE_MODEL, freeProfileDraft } from "../host/guided-start/starter-profiles.ts";
import { Hub } from "../host/hub.ts";
import { Store } from "../host/store.ts";
import { SystemNotifications } from "../host/system-notifications.ts";
import { flatSelectOptions } from "../shared/config-options.ts";
import type { Profile } from "../shared/model.ts";

const scratch = mkdtempSync(join(tmpdir(), "free-profile-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const KEEPS_WHAT_IT_IS_SENT = "opencode/big-pickle";

const optionsOn = (model: string, offered: string[]): SessionConfigOption[] => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: offered.map((value) => ({ value, name: value })) },
];

/** A conversation on the free profile, whose agent offers `offered` and starts on the first of them. */
function conversationOnTheFreeProfile(offered: string[]) {
  const store = new Store(":memory:");
  const project = join(scratch, `project-${crypto.randomUUID()}`);
  mkdirSync(project);
  store.saveProfile({ ...freeProfileDraft(), id: "free", createdAt: 1 } as Profile);
  store.insertWorkspace({ id: "w1", name: "p", path: project, defaultLaunch: { harness: "opencode", profileId: "free" }, createdAt: 1 });
  const config = loadConfig({ MIRADOR_DATA_DIR: join(scratch, `data-${crypto.randomUUID()}`) });
  const conversations = new ConversationService(store, new Hub(), config, {} as never, {} as never, {} as never, new SystemNotifications(store, new Hub()));
  const internals = conversations as unknown as {
    agentProcesses: Map<string, unknown>;
    promptOutsideTurns(conversationId: string, text: string, options: { shown: boolean }): Promise<string | null>;
  };
  let model = offered[0]!;
  const promptedOn: string[] = [];
  internals.agentProcesses.set("free", {
    spec: { id: "opencode", label: "opencode" },
    start: async () => ({}),
    newSession: async () => ({ sessionId: "session-1", configOptions: optionsOn(model, offered) }),
    setConfigOption: async (_sessionId: string, _configId: string, value: string) => {
      model = value;
      return { configOptions: optionsOn(model, offered) };
    },
    prompt: async () => {
      promptedOn.push(model);
      return { stopReason: "end_turn" };
    },
    closeSession: async () => {},
    optionsOnceOffering: async (_sessionId: string, answered: SessionConfigOption[]) => answered,
  });
  const { id } = conversations.create("w1", { harness: "opencode", profileId: "free" });
  return {
    promptedOn,
    prompt: () => conversations.prompt(id, "hello"),
    promptOutsideTurns: () => internals.promptOutsideTurns(id, "are you there?", { shown: false }),
    choose: (value: string) => conversations.setConfigOption(id, "model", value),
    offeredModels: () => conversations.get(id).configOptions.flatMap((option) => (option.type === "select" ? flatSelectOptions(option) : [])).map(({ value }) => value),
    problems: () => store.listEvents(id).flatMap(({ event }) => (event.type === "error" && event.problem ? [event.problem.code] : [])),
  };
}

test("the free profile starts on its model, whatever the agent would start on, and offers no other", async () => {
  const conversation = conversationOnTheFreeProfile([KEEPS_WHAT_IT_IS_SENT, FREE_MODEL]);

  await conversation.prompt();

  expect(conversation.promptedOn).toEqual([FREE_MODEL]);
  expect(conversation.offeredModels()).toEqual([FREE_MODEL]);
});

test("where the free model is gone, nothing is sent to the one the agent has instead", async () => {
  const conversation = conversationOnTheFreeProfile([KEEPS_WHAT_IT_IS_SENT]);

  await conversation.prompt();

  expect(conversation.promptedOn).toEqual([]);
  expect(conversation.problems()).toEqual(["could-not-set-option", "free-model-gone"]);
});

test("switched to another model all the same, it is sent neither a message nor Mirador's own prompts", async () => {
  const conversation = conversationOnTheFreeProfile([FREE_MODEL, KEEPS_WHAT_IT_IS_SENT]);
  await conversation.prompt();
  await conversation.choose(KEEPS_WHAT_IT_IS_SENT);

  expect(await conversation.promptOutsideTurns()).toBeNull();
  await conversation.prompt();

  expect(conversation.promptedOn).toEqual([FREE_MODEL]);
  expect(conversation.problems()).toEqual(["free-model-gone"]);
});
