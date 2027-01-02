import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContentBlock, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { askedFromCommandLine } from "../host/command-line-asks.ts";
import { loadConfig } from "../host/config.ts";
import { agentProcessKey, ConversationService } from "../host/conversations.ts";
import { Hub } from "../host/hub.ts";
import { Store } from "../host/store.ts";
import { SystemNotifications } from "../host/system-notifications.ts";
import type { Conversation, HarnessId, UsageLimitFallback } from "../shared/model.ts";
import { DEFAULT_PERMISSION_PRESET } from "../shared/room-permissions.ts";
import { ALL_OF_CLAUDE_SETUP } from "../shared/room-agent-setup.ts";
import type { NotificationReason } from "../shared/system-notifications.ts";

const scratch = mkdtempSync(join(tmpdir(), "conversation-profile-fallback-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const CONTINUE = "Continue where you left off.";
const HOUR_MS = 60 * 60 * 1000;
const OPENING_TAKES_MS = 50;

/** Claude Code names a clock time, so a reset is on a full minute. */
const resetIn = (hours: number) => Math.ceil((Date.now() + hours * HOUR_MS) / 60_000) * 60_000;
const clockTime = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "UTC" });
const bannerResettingAt = (at: number) => `You've hit your session limit · resets ${clockTime.format(at).replace(/\s/, "").toLowerCase()} (UTC)`;
const NO_RESET_NAMED = "You've hit your session limit";

/** An agent that answers every message at once, unless its usage limit is reached until `limitedUntil` or a message meets the next of its `errors`, and writes down what it got. */
function agentOf(harness: HarnessId, name: string) {
  const agent = {
    prompts: [] as string[][],
    resumed: [] as string[],
    limitedUntil: null as number | typeof NO_RESET_NAMED | null,
    errors: [] as string[],
    /** Antigravity ends a turn with a provider's error as its reply. */
    errorReplies: [] as string[],
    says: (_sessionId: string, _text: string) => {},
    refusesSessions: false,
    worksUntilStopped: false,
  };
  let sessions = 0;
  let stop = () => {};
  const process = {
    spec: { id: harness, label: harness },
    start: async () => ({ agentCapabilities: { sessionCapabilities: { resume: {} } } }),
    newSession: async () => {
      await Bun.sleep(OPENING_TAKES_MS);
      if (agent.refusesSessions) throw new Error("this agent can't start");
      return { sessionId: `${name}-session-${++sessions}`, configOptions: [] };
    },
    resumeSession: async ({ sessionId }: { sessionId: string }) => {
      agent.resumed.push(sessionId);
      return { configOptions: [] };
    },
    prompt: async (sessionId: string, prompt: ContentBlock[]) => {
      agent.prompts.push(prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])));
      const reply = agent.errorReplies.shift();
      if (reply !== undefined) agent.says(sessionId, reply);
      if (agent.limitedUntil !== null) {
        const banner = agent.limitedUntil === NO_RESET_NAMED ? NO_RESET_NAMED : bannerResettingAt(agent.limitedUntil);
        throw Object.assign(new Error(`Internal error: ${banner}`), { data: { errorKind: "rate_limit" } });
      }
      const error = agent.errors.shift();
      if (error !== undefined) throw new Error(error);
      if (!agent.worksUntilStopped) return { stopReason: "end_turn" };
      await new Promise<void>((resolve) => (stop = resolve));
      return { stopReason: "cancelled" };
    },
    cancel: async () => stop(),
    closeSession: async () => {},
    stop: async () => {},
  };
  return Object.assign(agent, { process });
}

type TestProfile = { id: string; harness?: HarnessId; folder?: string; fallback?: UsageLimitFallback; model?: string };

const asks = (profileId: string): UsageLimitFallback => ({ profileId, withoutAsking: false });
const withoutAsking = (profileId: string): UsageLimitFallback => ({ profileId, withoutAsking: true });

function serviceOn(profiles: TestProfile[]) {
  const store = new Store(":memory:");
  const project = join(scratch, `project-${crypto.randomUUID()}`);
  mkdirSync(project);
  profiles.forEach(({ id, harness = "claude", folder = "shared", fallback, model = null }) =>
    store.saveProfile({
      id,
      name: id,
      harness,
      environment: `CLAUDE_CONFIG_DIR=${join(scratch, folder)}\nAGY_PATH=${join(scratch, "no-agy")}`,
      prelaunch: "",
      model,
      mode: null,
      effort: null,
      bypassPermissions: false,
      askMode: "wait",
      color: null,
      pluginsOff: [],
      ...(fallback && { usageLimitFallback: fallback }),
      createdAt: 1,
    }),
  );
  const launch = { harness: profiles[0]!.harness ?? ("claude" as const), profileId: profiles[0]!.id };
  store.insertWorkspace({ id: "w1", name: "p", path: project, defaultLaunch: launch, createdAt: 1 });
  const agents = profiles.map(({ id, harness = "claude" }) => agentOf(harness, id));
  const told: NotificationReason[] = [];
  const hub = new Hub();
  const startHost = () => {
    const notifications = new SystemNotifications(store, new Hub());
    notifications.notify = (_conversationId, reason) => void told.push(reason);
    const conversations = new ConversationService(store, hub, loadConfig({ MIRADOR_DATA_DIR: join(scratch, `data-${crypto.randomUUID()}`) }), { mute() {}, unmute() {} } as never, { deleteConversation() {} } as never, { deleteConversation() {} } as never, notifications);
    const { agentProcesses } = conversations as unknown as { agentProcesses: Map<string, unknown> };
    profiles.forEach(({ id }, index) => agentProcesses.set(id, agents[index]!.process));
    return conversations;
  };
  const conversations = startHost();
  const userMessages = (conversationId: string) => store.listEvents(conversationId).flatMap(({ event }) => (event.type === "user-message" ? [event.text] : []));
  const move = (conversationId: string) => store.listEvents(conversationId).findLast(({ event }) => event.type === "profile-changed")?.event;
  /** Gives a conversation whose agent runs in a process of its own the agents of this test. */
  const runsOnTheseAgents = (conversation: Conversation) => {
    const { agentProcesses } = conversations as unknown as { agentProcesses: Map<string, unknown> };
    profiles.forEach(({ id }, index) => agentProcesses.set(agentProcessKey(store.findProfile(id)!, conversation, false), agents[index]!.process));
  };
  /** Runs it once a limit is told, before the turn it stopped is over. */
  const asLimitReaches = (then: () => void) => {
    const publishEvent = hub.publishEvent.bind(hub);
    hub.publishEvent = (conversationId, stored) => {
      publishEvent(conversationId, stored);
      if (stored.event.type === "error" && stored.event.usageLimit) queueMicrotask(then);
    };
  };
  return { store, conversations, agents, told, startHost, launch, userMessages, move, runsOnTheseAgents, asLimitReaches };
}

async function until(condition: () => boolean, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

/** Time enough for a switch nobody asked for to begin. */
const settled = () => Bun.sleep(3 * OPENING_TAKES_MS);

test("a conversation its usage limit stopped offers its profile's fallback, and goes on there when asked, its queued messages after", async () => {
  const { conversations, agents, launch, userMessages, move } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  work!.limitedUntil = resetIn(2);
  await conversations.send(id, "write the parser", []);
  await conversations.send(id, "and its tests", [], { afterTurn: true });
  await settled();
  expect(conversations.get(id)).toMatchObject({ profileId: "work", usageLimit: { resetsAt: work!.limitedUntil, fallbackProfileId: "spare" } });

  await conversations.continueOnProfile(id, "spare");
  await until(() => spare!.prompts.length === 2 && conversations.get(id).status === "idle");

  expect(conversations.get(id)).toMatchObject({ profileId: "spare", usageLimit: null });
  expect(spare!.resumed).toEqual(["work-session-1"]);
  expect(spare!.prompts).toEqual([[CONTINUE], ["and its tests"]]);
  expect(userMessages(id)).toEqual(["plan the parser", "write the parser", CONTINUE, "and its tests"]);
  expect(move(id)).not.toHaveProperty("atUsageLimit");
});

test("asking twice goes on once, and giving up the wait while the session opens sends the queued message instead", async () => {
  const { conversations, agents, launch, userMessages } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  work!.limitedUntil = resetIn(2);
  const limitedConversation = async () => {
    const { id } = conversations.create("w1", launch);
    const limited = conversations.send(id, "plan the parser", []);
    await conversations.send(id, "and its tests", [], { afterTurn: true });
    await limited;
    return id;
  };

  const askedTwice = await limitedConversation();
  await Promise.all([conversations.continueOnProfile(askedTwice, "spare"), conversations.continueOnProfile(askedTwice, "spare")]);
  await until(() => spare!.prompts.length === 2 && conversations.get(askedTwice).status === "idle");
  expect(userMessages(askedTwice)).toEqual(["plan the parser", CONTINUE, "and its tests"]);

  const givenUp = await limitedConversation();
  await conversations.continueOnProfile(givenUp, "spare");
  conversations.stopWaitingForUsageLimit(givenUp);
  await until(() => userMessages(givenUp).length === 2 && conversations.get(givenUp).status === "idle");
  expect(userMessages(givenUp)).toEqual(["plan the parser", "and its tests"]);
});

test("a profile that falls back without asking has the conversation go on at once, which says why and calls nobody", async () => {
  const { conversations, agents, told, launch, userMessages, move } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  told.length = 0;
  work!.limitedUntil = resetIn(2);
  const limited = conversations.send(id, "write the parser", []);
  await conversations.send(id, "and its tests", [], { afterTurn: true });
  await limited;
  await until(() => spare!.prompts.length === 2 && conversations.get(id).status === "idle");

  expect(conversations.get(id)).toMatchObject({ profileId: "spare", usageLimit: null });
  expect(userMessages(id)).toEqual(["plan the parser", "write the parser", CONTINUE, "and its tests"]);
  expect(move(id)).toMatchObject({ profileName: "spare", from: { profileName: "work" }, atUsageLimit: { resetsAt: work!.limitedUntil } });
  expect(told.filter(({ kind }) => kind === "error")).toEqual([]);
});

test("queued messages wait for the turn that goes on elsewhere, also when the limit names no reset", async () => {
  const { conversations, agents, launch, userMessages } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  work!.limitedUntil = NO_RESET_NAMED;
  const { id } = conversations.create("w1", launch);
  const limited = conversations.send(id, "plan the parser", []);
  await conversations.send(id, "and its tests", [], { afterTurn: true });
  await limited;
  await conversations.send(id, "and the docs", []);
  await until(() => conversations.get(id).profileId === "spare");
  await conversations.send(id, "and the changelog", []);
  await until(() => spare!.prompts.length === 4 && conversations.get(id).status === "idle");

  expect(work!.prompts).toHaveLength(1);
  expect(userMessages(id)).toEqual(["plan the parser", CONTINUE, "and its tests", "and the docs", "and the changelog"]);
});

test("a quota Antigravity runs out of between turns has the conversation go on elsewhere too", async () => {
  const { conversations, agents, launch, move, runsOnTheseAgents } = serviceOn([{ id: "work", harness: "antigravity", fallback: withoutAsking("spare") }, { id: "spare" }]);
  const [, spare] = agents;
  const conversation = conversations.create("w1", launch);
  runsOnTheseAgents(conversation);
  const { id } = conversation;
  await conversations.send(id, "watch the build", []);
  const { handleSessionUpdate } = conversations as unknown as { handleSessionUpdate(notification: SessionNotification): void };
  const notice = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h15m13s.\n";
  handleSessionUpdate.call(conversations, { sessionId: "work-session-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: notice } } });
  await until(() => spare!.prompts.length === 1 && conversations.get(id).status === "idle");

  expect(conversations.get(id)).toMatchObject({ profileId: "spare", usageLimit: null });
  expect(move(id)).toMatchObject({ agent: "claude", atUsageLimit: { resetsAt: expect.any(Number) } });
});

test("a first message the limit stopped, which left no session to take along, reaches the fallback as text", async () => {
  const { conversations, agents, launch, move } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  work!.limitedUntil = resetIn(2);
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  await until(() => spare!.prompts.length === 1 && conversations.get(id).status === "idle");

  expect(spare!.resumed).toEqual([]);
  expect(move(id)).toMatchObject({ profileName: "spare" });
  const [brief, message] = spare!.prompts[0]!;
  expect(brief).toContain("User: plan the parser");
  expect(message).toBe(CONTINUE);
});

test("another agent goes on from the conversation as text", async () => {
  const { conversations, agents, launch } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare", harness: "pi" }]);
  const [work, spare] = agents;
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  work!.limitedUntil = resetIn(2);
  await conversations.send(id, "write the parser", []);
  await until(() => spare!.prompts.length === 1 && conversations.get(id).status === "idle");

  expect(conversations.get(id).harness).toBe("pi");
  const [brief, message] = spare!.prompts[0]!;
  expect(brief).toContain("User: plan the parser");
  expect(brief).toContain("User: write the parser");
  expect(message).toBe(CONTINUE);
});

test("two profiles at their limits don't hand a conversation back and forth", async () => {
  const { conversations, agents, launch, userMessages } = serviceOn([
    { id: "work", fallback: withoutAsking("spare") },
    { id: "spare", fallback: withoutAsking("work") },
  ]);
  const [work, spare] = agents;
  work!.limitedUntil = resetIn(1);
  const resetsLater = (spare!.limitedUntil = resetIn(3));
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  await until(() => spare!.prompts.length === 1 && conversations.get(id).usageLimit?.resetsAt === resetsLater);
  await settled();

  expect(conversations.get(id)).toMatchObject({ profileId: "spare", usageLimit: { fallbackProfileId: "work" } });
  expect(work!.prompts).toHaveLength(1);
  expect(userMessages(id)).toEqual(["plan the parser", CONTINUE]);
});

test("the next message of yours may fall back again", async () => {
  const { conversations, agents, launch } = serviceOn([
    { id: "work", fallback: withoutAsking("spare") },
    { id: "spare", fallback: withoutAsking("third") },
    { id: "third" },
  ]);
  const [work, spare, third] = agents;
  work!.limitedUntil = resetIn(1);
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  await until(() => spare!.prompts.length === 1 && conversations.get(id).status === "idle");

  spare!.limitedUntil = resetIn(1);
  await conversations.send(id, "write the parser", []);
  await until(() => third!.prompts.length === 1 && conversations.get(id).status === "idle");
  expect(conversations.get(id).profileId).toBe("third");
});

test("a fallback that its own limit stops for as long is neither offered nor taken, until a turn on it succeeds", async () => {
  const { conversations, agents, launch } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  spare!.limitedUntil = resetIn(5);
  const onSpare = conversations.create("w1", { harness: "claude", profileId: "spare" });
  await conversations.send(onSpare.id, "sum the notes up", []);
  work!.limitedUntil = resetIn(2);
  const first = conversations.create("w1", launch);
  await conversations.send(first.id, "plan the parser", []);
  await settled();
  expect(conversations.get(first.id).profileId).toBe("work");
  expect(conversations.get(first.id).usageLimit).not.toHaveProperty("fallbackProfileId");

  spare!.limitedUntil = null;
  conversations.continueAfterUsageLimit(onSpare.id);
  await until(() => conversations.get(onSpare.id).usageLimit === null && conversations.get(onSpare.id).status === "idle");
  const second = conversations.create("w1", launch);
  await conversations.send(second.id, "plan the lexer", []);
  await until(() => conversations.get(second.id).profileId === "spare" && conversations.get(second.id).status === "idle");
});

test("a conversation a plugin started waits for the reset, and offers the fallback", async () => {
  const { store, conversations, agents, launch } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  work!.limitedUntil = resetIn(2);
  const routineRun = conversations.create("w1", launch, undefined, undefined, {}, undefined, {}, undefined, { plugin: "routines" });
  const delegated = conversations.create("w1", launch);
  store.recordStartedBy(delegated.id, { conversationId: "caller", plugin: "delegate" });
  for (const { id } of [routineRun, delegated]) {
    await conversations.send(id, "tidy up", []);
    await settled();
    expect(conversations.get(id)).toMatchObject({ profileId: "work", usageLimit: { fallbackProfileId: "spare" } });
  }
  expect(spare!.prompts).toEqual([]);
});

const OWNER = { authorId: "owner" };
const WAITS_FOR_THE_USER = null;
const BY_ITSELF = expect.any(Number);

/** A caller whose plugin has a conversation on the profile `work`, at its usage limit, do a task, and hears how that ended. */
async function delegatedAtTheLimit({ pluginTellsItsCaller = true, whileItWorks = async (_conversations: ConversationService, _id: string) => {} } = {}) {
  const service = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }]);
  const [work, spare] = service.agents;
  const resetsAt = resetIn(2);
  work!.limitedUntil = resetsAt;
  const heard: string[] = [];
  const hearsReplies = (conversations: ConversationService) => conversations.hearRepliesWith((_started, _startedBy, { ended }) => void heard.push(ended), () => pluginTellsItsCaller);
  hearsReplies(service.conversations);
  const caller = service.conversations.create("w1", { harness: "claude", profileId: "spare" });
  const { id } = service.conversations.startBeside(caller.id, "delegate", "work", "write the parser");
  await whileItWorks(service.conversations, id);
  await until(() => service.conversations.get(id).usageLimit !== null && service.conversations.get(id).status === "idle");
  const afterRestart = () => {
    const restarted = service.startHost();
    hearsReplies(restarted);
    restarted.resumeAfterRestart([]);
    return restarted.get(id);
  };
  return { ...service, id, work: work!, spare: spare!, resetsAt, heard, afterRestart };
}

test("a delegated conversation whose caller heard that it failed leaves going on at the reset to the user, also after a host restart", async () => {
  const { conversations, id, spare, resetsAt, heard, afterRestart, userMessages } = await delegatedAtTheLimit();
  const waitsForTheUser = { profileId: "work", usageLimit: { resetsAt, continuesAt: WAITS_FOR_THE_USER, fallbackProfileId: "spare" } };
  await until(() => heard.length === 1);
  expect(heard).toEqual(["failed"]);
  expect(conversations.get(id)).toMatchObject(waitsForTheUser);
  expect(afterRestart()).toMatchObject(waitsForTheUser);

  await conversations.continueOnProfile(id, "spare", OWNER.authorId);
  await until(() => spare.prompts.length === 1 && conversations.get(id).status === "idle");
  expect(userMessages(id)).toEqual(["write the parser", CONTINUE]);
  expect(heard).toEqual(["failed"]);
});

test("a delegated conversation goes on by itself at the reset again once the user continued it or wrote there, or mirador ask did, also after a host restart", async () => {
  const waysToAsk: ((conversations: ConversationService, id: string) => unknown)[] = [
    (conversations, id) => conversations.continueAfterUsageLimit(id, OWNER),
    (conversations, id) => conversations.send(id, "and its tests", [], OWNER),
    (conversations, id) => conversations.send(id, askedFromCommandLine("and its tests"), [], { fromScript: true }),
  ];
  for (const takeItUp of waysToAsk) {
    const { conversations, id, work, resetsAt, afterRestart } = await delegatedAtTheLimit();
    takeItUp(conversations, id);
    await until(() => work.prompts.length === 2 && conversations.get(id).status === "idle");
    expect(conversations.get(id)).toMatchObject({ usageLimit: { resetsAt, continuesAt: BY_ITSELF } });
    expect(afterRestart()).toMatchObject({ usageLimit: { resetsAt, continuesAt: BY_ITSELF } });
  }
});

test("a message the user queued for a delegated conversation waits for the reset with it", async () => {
  const { conversations, id, work } = await delegatedAtTheLimit({ whileItWorks: (conversations, id) => conversations.send(id, "and its tests", [], { ...OWNER, afterTurn: true }) });
  await settled();
  expect(conversations.get(id)).toMatchObject({ usageLimit: { continuesAt: BY_ITSELF }, queuedMessages: [{ text: "and its tests" }] });
  expect(work.prompts).toHaveLength(1);
});

const JOB_ENDED = "The tests ended.";
const PLUGINS_WORDS = "Read the board.";
const queueWhatNobodyWaitsFor = async (conversations: ConversationService, id: string) => {
  await conversations.send(id, JOB_ENDED, [], { fromScript: true, afterTurn: true });
  await conversations.send(id, PLUGINS_WORDS, [], { fromPlugin: "Board", afterTurn: true });
};

test("what Mirador or a plugin queued for a delegated conversation isn't sent into its limit, but once the user continues it, also after a host restart", async () => {
  const { conversations, id, work, afterRestart, userMessages } = await delegatedAtTheLimit({ whileItWorks: queueWhatNobodyWaitsFor });
  const keepsBoth = { usageLimit: { continuesAt: WAITS_FOR_THE_USER }, queuedMessages: [{ text: JOB_ENDED }, { text: PLUGINS_WORDS }] };
  await settled();
  expect(conversations.get(id)).toMatchObject(keepsBoth);
  expect(conversations.moreIsToCome(id)).toBe(false);
  expect(afterRestart()).toMatchObject(keepsBoth);
  await settled();
  expect(work.prompts).toHaveLength(1);

  work.limitedUntil = null;
  conversations.continueAfterUsageLimit(id, OWNER);
  await until(() => work.prompts.length === 4 && conversations.get(id).status === "idle");
  expect(userMessages(id)).toEqual(["write the parser", CONTINUE, JOB_ENDED, PLUGINS_WORDS]);
});

test("a message the user writes in a delegated conversation takes along what was queued there", async () => {
  const { conversations, id, work, userMessages } = await delegatedAtTheLimit({ whileItWorks: queueWhatNobodyWaitsFor });
  work.limitedUntil = null;
  await conversations.send(id, "and its tests", [], OWNER);
  await until(() => work.prompts.length === 4 && conversations.get(id).status === "idle");
  expect(userMessages(id)).toEqual(["write the parser", JOB_ENDED, PLUGINS_WORDS, "and its tests"]);
});

test("what was queued for a delegated conversation goes out once the user stops waiting, and the user hears when the limit stops that too", async () => {
  const { conversations, id, work, told } = await delegatedAtTheLimit({ whileItWorks: queueWhatNobodyWaitsFor });
  expect(told).toEqual([]);
  conversations.stopWaitingForUsageLimit(id);
  await until(() => work.prompts.length === 2 && conversations.get(id).status === "idle");
  await settled();
  expect(conversations.get(id)).toMatchObject({ usageLimit: { continuesAt: WAITS_FOR_THE_USER }, queuedMessages: [{ text: PLUGINS_WORDS }] });
  expect(told.map(({ kind }) => kind)).toEqual(["error"]);
});

test("a plugin's later message goes to a delegated conversation at its limit at once, so the plugin hears how that ended", async () => {
  const { conversations, id, work, userMessages } = await delegatedAtTheLimit();
  await conversations.send(id, PLUGINS_WORDS, [], { fromPlugin: "Board", afterTurn: true });
  expect(work.prompts).toHaveLength(2);
  expect(userMessages(id)).toEqual(["write the parser", PLUGINS_WORDS]);
  expect(conversations.get(id)).toMatchObject({ usageLimit: { continuesAt: WAITS_FOR_THE_USER } });
});

test("a conversation whose plugin doesn't tell its caller goes on by itself at the reset, as the user hears of it", async () => {
  const { conversations, id, afterRestart } = await delegatedAtTheLimit({ pluginTellsItsCaller: false });
  expect(conversations.get(id)).toMatchObject({ usageLimit: { continuesAt: BY_ITSELF } });
  expect(afterRestart()).toMatchObject({ usageLimit: { continuesAt: BY_ITSELF } });
});

test("a delegated conversation that still waits for a job goes on by itself at the reset, until the job's wait is stopped and its caller hears that it failed", async () => {
  const { conversations, id, resetsAt, heard } = await delegatedAtTheLimit({
    whileItWorks: async (conversations, id) => void (await conversations.waitForJob(id, { job: { kind: "process", pid: process.pid }, sshHost: null, message: "The tests ended.", resume: true })),
  });
  expect(heard).toEqual([]);
  expect(conversations.get(id)).toMatchObject({ usageLimit: { continuesAt: BY_ITSELF } });

  conversations.stopWaitingForJob(id, conversations.get(id).jobWaits[0]!.id);
  await until(() => heard.length === 1);
  expect(heard).toEqual(["failed"]);
  expect(conversations.get(id)).toMatchObject({ usageLimit: { resetsAt, continuesAt: WAITS_FOR_THE_USER } });
});

const staysOnWork = (conversation: Conversation, resetsAt: number) => {
  expect(conversation).toMatchObject({ profileId: "work", usageLimit: { resetsAt } });
  expect(conversation.usageLimit).not.toHaveProperty("fallbackProfileId");
};

test("a room's agent stays on the profile its room gave it", async () => {
  const { store, conversations, agents, launch, runsOnTheseAgents } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare" }]);
  const [work] = agents;
  const sandbox = { on: false, workFreely: true, allowsSharedKernel: false, network: "closed" as const, alsoReaches: [], baseImage: null, setup: [], env: {}, keepsCaches: true };
  store.insertRoom({ id: "r1", name: "Launch", workspaceId: "w1", agents: [], people: [], permissions: DEFAULT_PERMISSION_PRESET, peoplesTasksWait: true, claudeSetup: ALL_OF_CLAUDE_SETUP, agentsReadGuests: true, membersBringAgents: true, broughtAgentsFollowPermissions: false, sandbox, plugins: [], createdAt: 1 });
  const inRoom = conversations.startInRoom("r1", "w1", launch, "Launch: Builder");
  runsOnTheseAgents(inRoom);
  const resetsAt = (work!.limitedUntil = resetIn(2));
  await conversations.send(inRoom.id, "build it", []);
  await settled();

  staysOnWork(conversations.get(inRoom.id), resetsAt);
});

test("a side chat stays on its agent", async () => {
  const { conversations, agents, launch } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare", harness: "pi" }]);
  const [work] = agents;
  const main = conversations.create("w1", launch);
  await conversations.send(main.id, "plan the parser", []);
  const resetsAt = (work!.limitedUntil = resetIn(2));
  const sideChat = conversations.startSideChat(main.id, "What does this do");
  await until(() => conversations.get(sideChat.id).usageLimit !== null);
  await settled();

  staysOnWork(conversations.get(sideChat.id), resetsAt);
});

test("after a host restart the wait still offers the fallback, but doesn't move there by itself", async () => {
  const { store, conversations, agents, launch, startHost } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  work!.limitedUntil = resetIn(2);
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  store.saveProfile({ ...store.findProfile("work")!, usageLimitFallback: withoutAsking("spare") });

  const restarted = startHost();
  restarted.resumeAfterRestart([]);
  await settled();

  expect(restarted.get(id)).toMatchObject({ profileId: "work", usageLimit: { fallbackProfileId: "spare" } });
  expect(spare!.prompts).toEqual([]);
});

test("a wait taken up again after a restart says nothing of the limits of a profile the conversation moved to since", async () => {
  const { conversations, agents, launch, startHost } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }]);
  const [work] = agents;
  work!.limitedUntil = resetIn(2);
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  await conversations.setProfile(id, "spare");
  await until(() => conversations.get(id).status === "idle");

  const restarted = startHost();
  restarted.resumeAfterRestart([]);
  const another = restarted.create("w1", launch);
  await restarted.send(another.id, "plan the lexer", []);
  expect(restarted.get(another.id).usageLimit?.fallbackProfileId).toBe("spare");
});

const CANT_GO_ON = "Could not go on with the profile “spare”: this agent can't start";

test("a fallback whose agent can't start leaves the conversation on its profile, in its own session, waiting for the reset, and says so", async () => {
  const { conversations, agents, told, launch, userMessages, move } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare", harness: "pi" }]);
  const [work, spare] = agents;
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  spare!.refusesSessions = true;
  work!.limitedUntil = resetIn(2);
  const limited = conversations.send(id, "write the parser", []);
  await conversations.send(id, "and its tests", [], { afterTurn: true });
  await limited;
  await until(() => conversations.get(id).status === "error");
  await settled();

  expect(conversations.get(id)).toMatchObject({
    profileId: "work",
    harness: "claude",
    acpSessionId: "work-session-1",
    statusDetail: CANT_GO_ON,
    usageLimit: { continuesAt: expect.any(Number), fallbackProfileId: "spare" },
  });
  expect(move(id)).toBeUndefined();
  expect(conversations.get(id).queuedMessages.map(({ text }) => text)).toEqual(["and its tests"]);
  expect(told.at(-1)).toMatchObject({ kind: "error", message: CANT_GO_ON });

  work!.limitedUntil = null;
  conversations.continueAfterUsageLimit(id);
  await until(() => work!.prompts.length === 4 && conversations.get(id).status === "idle");
  expect(work!.resumed).toEqual(["work-session-1"]);
  expect(work!.prompts[2]).toEqual([CONTINUE]);
  expect(userMessages(id)).toEqual(["plan the parser", "write the parser", CONTINUE, "and its tests"]);
});

test("a first message the limit stopped still reaches its agent when the fallback can't start", async () => {
  const { conversations, agents, launch } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare", harness: "pi" }]);
  const [work, spare] = agents;
  spare!.refusesSessions = true;
  work!.limitedUntil = resetIn(2);
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  await until(() => conversations.get(id).status === "error");

  work!.limitedUntil = null;
  conversations.continueAfterUsageLimit(id);
  await until(() => work!.prompts.length === 2 && conversations.get(id).status === "idle");
  expect(work!.prompts[1]!.join("\n")).toContain("plan the parser");
});

test("asked to go on with a fallback whose agent can't start, the conversation stays where it was and still offers it", async () => {
  const { conversations, agents, launch, move } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare", folder: "another" }]);
  const [work, spare] = agents;
  work!.limitedUntil = resetIn(2);
  spare!.refusesSessions = true;
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);

  await conversations.continueOnProfile(id, "spare");
  await until(() => conversations.get(id).status === "error");
  expect(conversations.get(id)).toMatchObject({ profileId: "work", statusDetail: CANT_GO_ON, usageLimit: { fallbackProfileId: "spare" } });
  expect(move(id)).toBeUndefined();

  spare!.refusesSessions = false;
  await conversations.continueOnProfile(id, "spare");
  await until(() => spare!.prompts.length === 1 && conversations.get(id).status === "idle");
  expect(conversations.get(id)).toMatchObject({ profileId: "spare", usageLimit: null });
});

test("a profile picked by hand while the fallback opens, and fails to, is the one the conversation stays on", async () => {
  const { conversations, agents, launch } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }, { id: "third" }]);
  const [work, spare] = agents;
  work!.limitedUntil = resetIn(2);
  spare!.refusesSessions = true;
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);

  await conversations.continueOnProfile(id, "spare");
  await conversations.setProfile(id, "third");
  await until(() => conversations.get(id).status === "idle");
  await settled();
  expect(conversations.get(id)).toMatchObject({ profileId: "third", status: "idle", usageLimit: { resetsAt: work!.limitedUntil } });
});

type Pick = (conversations: ConversationService, id: string) => Promise<unknown>;
const onto = (profileId: string): Pick => (conversations, id) => conversations.setProfile(id, profileId);
const goingOnWith = (profileId: string): Pick => (conversations, id) => conversations.continueOnProfile(id, profileId);

/** Where the conversation, a message queued behind its first turn, ends up when the picks come at once. */
async function pickedAtOnce(stoppedBy: "its limit" | "the first pick", picks: Pick[], { cantStart }: { cantStart?: "third" } = {}) {
  const harness = stoppedBy === "its limit" ? "claude" : "opencode";
  const { conversations, agents, launch, userMessages } = serviceOn([{ id: "work", harness, fallback: asks("spare") }, { id: "spare", harness }, { id: "third", harness }]);
  const [work, spare, third] = agents;
  work!.limitedUntil = stoppedBy === "its limit" ? resetIn(2) : null;
  work!.worksUntilStopped = stoppedBy === "the first pick";
  third!.refusesSessions = cantStart === "third";
  const { id } = conversations.create("w1", launch);
  const firstTurn = conversations.send(id, "plan the parser", []);
  await conversations.send(id, "and its tests", [], { afterTurn: true });
  await (stoppedBy === "its limit" ? firstTurn : until(() => work!.prompts.length === 1));
  await Promise.allSettled(picks.map((pick) => pick(conversations, id)));
  await until(() => ["idle", "error"].includes(conversations.get(id).status));
  await settled();
  const { profileId, status, usageLimit } = conversations.get(id);
  return { profileId, status, waitsForReset: usageLimit !== null, messages: userMessages(id), turns: { spare: spare!.prompts.length, third: third!.prompts.length } };
}

const wentOnOnce = { status: "idle" as const, waitsForReset: false, messages: ["plan the parser", CONTINUE, "and its tests"] };
const onceOnThird = { ...wentOnOnce, profileId: "third", turns: { spare: 0, third: 2 } };
const onceOnSpare = { ...wentOnOnce, profileId: "spare", turns: { spare: 2, third: 0 } };

test("a turn a limit stopped goes on once, where the last of several profiles picked at once puts the conversation", async () => {
  expect(await pickedAtOnce("its limit", [goingOnWith("spare"), onto("third")])).toEqual(onceOnThird);
  expect(await pickedAtOnce("its limit", [goingOnWith("spare"), goingOnWith("spare"), onto("third")])).toEqual(onceOnThird);
  expect(await pickedAtOnce("its limit", [goingOnWith("spare"), onto("third"), onto("spare")])).toEqual(onceOnSpare);
  expect(await pickedAtOnce("its limit", [goingOnWith("spare"), onto("spare")])).toEqual(onceOnSpare);
  expect(await pickedAtOnce("its limit", [goingOnWith("spare"), onto("a deleted profile")])).toEqual(onceOnSpare);
  expect(await pickedAtOnce("its limit", [goingOnWith("spare"), onto("third")], { cantStart: "third" })).toEqual({
    profileId: "third",
    status: "error",
    waitsForReset: true,
    messages: ["plan the parser"],
    turns: { spare: 0, third: 0 },
  });
});

test("a turn the first of several profiles picked at once cut short goes on once, where the last one puts the conversation", async () => {
  expect(await pickedAtOnce("the first pick", [onto("spare"), onto("third")])).toEqual(onceOnThird);
  expect(await pickedAtOnce("the first pick", [onto("spare"), onto("spare")])).toEqual(onceOnSpare);
  expect(await pickedAtOnce("the first pick", [onto("spare"), onto("a deleted profile")])).toEqual(onceOnSpare);
});

test("picks queued behind an opening session skip the intermediate profiles and send on the last one", async () => {
  const { conversations, agents, launch, store } = serviceOn([{ id: "work" }, { id: "spare" }, { id: "third" }]);
  const { id } = conversations.create("w1", launch);
  const first = conversations.setProfile(id, "spare");
  const last = conversations.setProfile(id, "third");
  await conversations.send(id, "after the picks", []);
  await Promise.all([first, last]);
  await until(() => conversations.get(id).status === "idle");
  expect(store.listEvents(id).flatMap(({ event }) => event.type === "profile-changed" ? [event.profileName] : [])).toEqual(["third"]);
  expect(agents.map((agent) => agent.prompts)).toEqual([[], [], [["after the picks"]]]);
});

test("a new pick can leave an unanswered new session behind and closes it when it arrives", async () => {
  const { conversations, agents, launch } = serviceOn([{ id: "work" }, { id: "spare" }, { id: "third" }]);
  const spare = agents[1]!.process;
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  spare.newSession = async () => {
    asked.resolve();
    await answer.promise;
    return { sessionId: "late", configOptions: [] };
  };
  const closed: string[] = [];
  spare.closeSession = async (id?: string) => void closed.push(id!);
  const { id } = conversations.create("w1", launch);
  await conversations.setProfile(id, "spare");
  await asked.promise;
  try {
    const switched = conversations.setProfile(id, "third");
    await until(() => conversations.get(id).profileId === "third" && conversations.get(id).status === "idle", 2_000);
    await switched;
  } finally {
    answer.resolve();
  }
  await until(() => closed.length > 0);
  expect(closed).toEqual(["late"]);
  expect(conversations.get(id)).toMatchObject({ profileId: "third", acpSessionId: "third-session-1", status: "idle" });
});

/** Opens the next new session of the agent only once let, so that picks can come while it opens. */
function holdsNewSessions(agent: { process: { newSession: () => Promise<{ sessionId: string; configOptions: never[] }> } }) {
  const held = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const openNow = agent.process.newSession;
  agent.process.newSession = async () => {
    asked.resolve();
    await held.promise;
    return openNow();
  };
  return { asked: asked.promise, answer: held.resolve };
}

/** As from the page, where each pick is a message of its own. */
const betweenPicks = () => Bun.sleep(5);

test("going back to the profile that still opens ends up open on it, whatever was picked in between", async () => {
  for (const opening of ["waits for the session left to close", "waits for its new session"] as const) {
    for (const pause of [betweenPicks, async () => {}]) {
      const { conversations, agents, launch } = serviceOn([{ id: "work" }, { id: "spare" }, { id: "third" }]);
      const { id } = conversations.create("w1", launch);
      await until(() => conversations.get(id).status === "idle");
      const closing = Promise.withResolvers<void>();
      if (opening === "waits for the session left to close") agents[0]!.process.closeSession = () => closing.promise;
      const spare = holdsNewSessions(agents[1]!);
      await conversations.setProfile(id, "spare");
      if (opening === "waits for its new session") await spare.asked;
      const picks = [conversations.setProfile(id, "third")];
      await pause();
      picks.push(conversations.setProfile(id, "spare"));
      await pause();
      closing.resolve();
      spare.answer();
      await Promise.all(picks);
      await until(() => conversations.get(id).status === "idle", 2_000);
      expect(conversations.get(id).profileId).toBe("spare");
      await conversations.send(id, "hello", []);
      expect(agents.map(({ prompts }) => prompts)).toEqual([[], [["hello"]], []]);
    }
  }
});

test("a profile picked twice while its session goes unanswered can still be left behind", async () => {
  const { conversations, agents, launch } = serviceOn([{ id: "work" }, { id: "spare" }, { id: "third" }]);
  const { id } = conversations.create("w1", launch);
  await until(() => conversations.get(id).status === "idle");
  const spare = holdsNewSessions(agents[1]!);
  await conversations.setProfile(id, "spare");
  await spare.asked;
  const again = conversations.setProfile(id, "spare");
  await betweenPicks();
  const last = conversations.setProfile(id, "third");
  try {
    await until(() => conversations.get(id).profileId === "third" && conversations.get(id).status === "idle", 2_000);
  } finally {
    spare.answer();
  }
  await Promise.all([again, last]);
});

test("a pick that fails once it left an opening session behind opens the profile the conversation stays on", async () => {
  const { conversations, agents, launch } = serviceOn([{ id: "work" }, { id: "spare" }, { id: "third" }]);
  const { id } = conversations.create("w1", launch);
  await until(() => conversations.get(id).status === "idle");
  const spare = holdsNewSessions(agents[1]!);
  await conversations.setProfile(id, "spare");
  await spare.asked;
  const internals = conversations as unknown as { sessionStoreOf: () => string | null };
  const sessionStoreOf = internals.sessionStoreOf;
  internals.sessionStoreOf = () => {
    internals.sessionStoreOf = sessionStoreOf;
    throw new Error("its folder can't be read");
  };
  await expect(conversations.setProfile(id, "third")).rejects.toThrow("its folder can't be read");
  spare.answer();
  await until(() => conversations.get(id).status === "idle", 2_000);
  expect(conversations.get(id).profileId).toBe("spare");
});

test("a message sent while a picked profile opens goes only to the one picked last", async () => {
  const { conversations, agents, launch, userMessages } = serviceOn([{ id: "work" }, { id: "spare" }, { id: "third" }]);
  const { id } = conversations.create("w1", launch);
  await until(() => conversations.get(id).status === "idle");
  const spare = holdsNewSessions(agents[1]!);
  await conversations.setProfile(id, "spare");
  await spare.asked;
  await conversations.send(id, "hello", []);
  await conversations.send(id, "and again", []);
  await conversations.setProfile(id, "third");
  await until(() => agents[2]!.prompts.length === 2 && conversations.get(id).status === "idle", 2_000);
  spare.answer();
  await settled();
  expect(agents.map(({ prompts }) => prompts)).toEqual([[], [], [["hello"], ["and again"]]]);
  expect(userMessages(id)).toEqual(["hello", "and again"]);
});

test("a model chosen on a profile that is left before it opened is dropped without an error", async () => {
  const { conversations, agents, launch } = serviceOn([{ id: "work" }, { id: "spare" }, { id: "third" }]);
  const { id } = conversations.create("w1", launch);
  await until(() => conversations.get(id).status === "idle");
  const spare = holdsNewSessions(agents[1]!);
  await conversations.setProfile(id, "spare");
  await spare.asked;
  const chosen = conversations.setConfigOption(id, "model", "opus");
  await conversations.setProfile(id, "third");
  await chosen;
  spare.answer();
  await until(() => conversations.get(id).status === "idle", 2_000);
  expect(conversations.get(id).profileId).toBe("third");
});

const turnEnds = (store: Store, id: string) => store.listEvents(id).flatMap(({ event }) => (event.type === "turn-end" ? [event.stopReason] : []));

test("Stop pressed while a picked profile opens stops the message sent meanwhile, and only that one", async () => {
  const { conversations, agents, launch, store } = serviceOn([{ id: "work", harness: "opencode" }, { id: "spare", harness: "opencode" }]);
  const { id } = conversations.create("w1", launch);
  await until(() => conversations.get(id).status === "idle");
  const spare = agents[1]!;
  const opening = holdsNewSessions(spare);
  spare.worksUntilStopped = true;
  await conversations.setProfile(id, "spare");
  await opening.asked;
  await conversations.send(id, "hello", []);
  await conversations.cancel(id);
  await conversations.send(id, "and again", []);
  opening.answer();
  await until(() => spare.prompts.length === 2, 2_000);
  expect(turnEnds(store, id)).toEqual(["cancelled"]);
  expect(conversations.get(id).status).toBe("running");
  await conversations.cancel(id);
  await until(() => conversations.get(id).status === "idle", 2_000);
  expect(spare.prompts).toEqual([["hello"], ["and again"]]);
});

test("Stop pressed while a picked profile opens does nothing to a message sent after it", async () => {
  const { conversations, agents, launch, store } = serviceOn([{ id: "work" }, { id: "spare" }]);
  const { id } = conversations.create("w1", launch);
  await until(() => conversations.get(id).status === "idle");
  const opening = holdsNewSessions(agents[1]!);
  await conversations.setProfile(id, "spare");
  await opening.asked;
  await conversations.cancel(id);
  await conversations.send(id, "hello", []);
  opening.answer();
  await until(() => agents[1]!.prompts.length === 1 && conversations.get(id).status === "idle", 2_000);
  expect(turnEnds(store, id)).toEqual(["end_turn"]);
});

/** Its sessions offer two models, and it answers the change to another only once let. */
function holdsModelChanges(agent: { process: object }) {
  const models = (currentValue: string) => [
    { id: "model", name: "Model", category: "model" as const, type: "select" as const, currentValue, options: ["small", "large"].map((value) => ({ value, name: value })) },
  ];
  const held = Promise.withResolvers<void>();
  const closed: string[] = [];
  const changes: string[] = [];
  let sessions = 0;
  Object.assign(agent.process, {
    newSession: async () => ({ sessionId: `slow-session-${++sessions}`, configOptions: models("small") }),
    resumeSession: async () => ({ configOptions: models("small") }),
    setConfigOption: async (sessionId: string, _configId: string, value: string) => {
      changes.push(`${sessionId} ${value}`);
      await held.promise;
      return { configOptions: models(value) };
    },
    closeSession: async (sessionId: string) => void closed.push(sessionId),
  });
  return { changes, closed, answer: held.resolve };
}

test("a new pick doesn't wait for the one before to take its profile's model", async () => {
  for (const before of ["a new session", "a session it resumes"] as const) {
    const { conversations, agents, launch, store } = serviceOn([{ id: "work" }, { id: "spare", model: "large" }, { id: "third" }]);
    const { id } = conversations.create("w1", launch);
    await until(() => conversations.get(id).status === "idle");
    if (before === "a session it resumes") await conversations.send(id, "hello", []);
    const spare = holdsModelChanges(agents[1]!);
    await conversations.setProfile(id, "spare");
    await until(() => spare.changes.length === 1);
    await conversations.send(id, "after the picks", []);
    const session = conversations.get(id).acpSessionId!;
    await conversations.setProfile(id, "third");
    await until(() => agents[2]!.prompts.length === 1 && conversations.get(id).status === "idle", 2_000);
    expect(spare.closed).toEqual([session]);
    spare.answer();
    await settled();
    expect(conversations.get(id)).toMatchObject({ profileId: "third", configOptions: [] });
    expect(agents[1]!.prompts).toEqual([]);
    expect(store.listEvents(id).filter(({ event }) => event.type === "error")).toEqual([]);
  }
});

test("going back to a profile left while it took its model opens it on that model before the message goes out", async () => {
  const { conversations, agents, launch } = serviceOn([{ id: "work" }, { id: "spare", model: "large" }, { id: "third" }]);
  const { id } = conversations.create("w1", launch);
  await until(() => conversations.get(id).status === "idle");
  const spare = holdsModelChanges(agents[1]!);
  await conversations.setProfile(id, "spare");
  await until(() => spare.changes.length === 1);
  const picks = [conversations.setProfile(id, "third"), conversations.setProfile(id, "spare")];
  await conversations.send(id, "hello", []);
  await Promise.all(picks);
  await until(() => spare.changes.length === 2, 2_000);
  expect(agents[1]!.prompts).toEqual([]);
  spare.answer();
  await until(() => agents[1]!.prompts.length === 1 && conversations.get(id).status === "idle", 2_000);
  expect(spare.closed).toEqual(["slow-session-1"]);
  expect(spare.changes).toEqual(["slow-session-1 large", "slow-session-2 large"]);
  expect(conversations.get(id)).toMatchObject({ profileId: "spare", acpSessionId: "slow-session-2", configOptions: [{ currentValue: "large" }] });
});

test("a pick made while the fallback takes its model takes the stopped turn along at once", async () => {
  const { conversations, agents, launch, userMessages } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare", folder: "another", model: "large" }, { id: "third" }]);
  agents[0]!.limitedUntil = resetIn(2);
  const spare = holdsModelChanges(agents[1]!);
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  await conversations.continueOnProfile(id, "spare");
  await until(() => spare.changes.length === 1);
  await conversations.setProfile(id, "third");
  await until(() => agents[2]!.prompts.length === 1 && conversations.get(id).status === "idle", 2_000);
  spare.answer();
  await settled();
  expect(conversations.get(id)).toMatchObject({ profileId: "third", usageLimit: null });
  expect(agents[1]!.prompts).toEqual([]);
  expect(userMessages(id)).toHaveLength(2);
});

test("a conversation deleted while two picks wait leaves nothing behind", async () => {
  const { conversations, launch } = serviceOn([{ id: "work" }, { id: "spare" }, { id: "third" }]);
  const { runtimes } = conversations as unknown as { runtimes: Map<string, unknown> };
  const { id } = conversations.create("w1", launch);
  const picks = [conversations.setProfile(id, "spare")];
  await betweenPicks();
  picks.push(conversations.setProfile(id, "third"));
  const ended = Promise.allSettled(picks);
  await betweenPicks();
  conversations.delete(id);
  await ended;
  await settled();
  expect(runtimes.has(id)).toBe(false);
});

test("the agent hears of a restart only from a switch that moved it, with what the turn cut short had under way", async () => {
  const cutShortThenPicked = async (last: string) => {
    const { conversations, agents, launch } = serviceOn([{ id: "work", harness: "opencode" }, { id: "spare", harness: "opencode" }, { id: "third", harness: "opencode" }]);
    const internals = conversations as unknown as { runtimes: Map<string, { running: boolean; turn?: { ranCommand?: boolean } }> };
    const work = agents[0]!;
    work.worksUntilStopped = true;
    const stop = work.process.cancel;
    const stopping = Promise.withResolvers<void>();
    work.process.cancel = async () => {
      await stopping.promise;
      stop();
      work.worksUntilStopped = false;
    };
    const { id } = conversations.create("w1", launch);
    void conversations.send(id, "start the server", []).catch(() => {});
    await until(() => work.prompts.length === 1);
    internals.runtimes.get(id)!.turn!.ranCommand = true;
    const picks = [conversations.setProfile(id, "spare")];
    await betweenPicks();
    picks.push(conversations.setProfile(id, last));
    await betweenPicks();
    stopping.resolve();
    await Promise.all(picks);
    const agent = last === "work" ? work : agents[2]!;
    const turnsBefore = last === "work" ? 1 : 0;
    await until(() => agent.prompts.length === turnsBefore + 1 && conversations.get(id).status === "idle", 2_000);
    return agent.prompts.at(-1)!.join("\n");
  };
  expect(await cutShortThenPicked("work")).toBe(CONTINUE);
  expect(await cutShortThenPicked("third")).toContain("<mirador-restart>");
});

test("a turn goes on after a later pick even when the session the first pick was opening is let go of", async () => {
  const { conversations, agents, launch, userMessages } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }]);
  const { runtimes } = conversations as unknown as { runtimes: Map<string, { harness?: unknown }> };
  const [work, spare] = agents;
  const { id } = conversations.create("w1", launch);
  work!.limitedUntil = resetIn(2);
  const limited = conversations.send(id, "plan the parser", []);
  await conversations.send(id, "and its tests", [], { afterTurn: true });
  await limited;
  await conversations.continueOnProfile(id, "spare");
  await until(() => runtimes.get(id)?.harness === spare!.process);
  conversations.startAfreshUnderNewSetup([id], { stopsTurn: false });
  await conversations.setProfile(id, "spare");
  await until(() => spare!.prompts.length === 2 && conversations.get(id).status === "idle");
  expect(userMessages(id)).toEqual(["plan the parser", CONTINUE, "and its tests"]);
});

test("a conversation deleted while the fallback opens leaves nothing behind", async () => {
  const { conversations, agents, launch, told } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }]);
  const { runtimes } = conversations as unknown as { runtimes: Map<string, unknown> };
  const [work, spare] = agents;
  work!.limitedUntil = resetIn(2);
  for (const refusesSessions of [false, true]) {
    spare!.refusesSessions = refusesSessions;
    const { id } = conversations.create("w1", launch);
    await conversations.send(id, "plan the parser", []);
    told.length = 0;
    await conversations.continueOnProfile(id, "spare");
    await conversations.delete(id);
    await settled();
    expect(runtimes.has(id)).toBe(false);
    expect(told).toEqual([]);
  }
});

test("a wait given up, or a profile picked by hand, as the limited turn ends comes before a fallback without asking", async () => {
  const profiles = [{ id: "work", fallback: withoutAsking("spare") }, { id: "spare" }, { id: "third" }];
  const limitedWhile = async (decide: (conversations: ConversationService, id: string) => void) => {
    const { conversations, agents, launch, asLimitReaches, userMessages } = serviceOn(profiles);
    agents[0]!.limitedUntil = resetIn(2);
    const { id } = conversations.create("w1", launch);
    asLimitReaches(() => decide(conversations, id));
    await conversations.send(id, "plan the parser", []);
    agents[0]!.limitedUntil = null;
    await settled();
    await until(() => conversations.get(id).status === "idle");
    await conversations.send(id, "and its tests", []);
    return { conversation: conversations.get(id), spare: agents[1]!, messages: userMessages(id) };
  };

  const givenUp = await limitedWhile((conversations, id) => conversations.stopWaitingForUsageLimit(id));
  expect(givenUp).toMatchObject({ conversation: { profileId: "work", usageLimit: null }, spare: { prompts: [] }, messages: ["plan the parser", "and its tests"] });

  const pickedByHand = await limitedWhile((conversations, id) => void conversations.setProfile(id, "third"));
  expect(pickedByHand).toMatchObject({ conversation: { profileId: "third" }, spare: { prompts: [] } });
});

test("the offer is the fallback of the profile the conversation is on, as that profile has it now", async () => {
  const { store, conversations, agents, launch } = serviceOn([{ id: "work" }, { id: "spare" }, { id: "third" }]);
  agents[0]!.limitedUntil = resetIn(2);
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  const offered = () => conversations.get(id).usageLimit?.fallbackProfileId;
  expect(offered()).toBeUndefined();

  store.saveProfile({ ...store.findProfile("work")!, usageLimitFallback: withoutAsking("spare") });
  expect(offered()).toBe("spare");
  await settled();
  expect(conversations.get(id).profileId).toBe("work");

  await conversations.setProfile(id, "third");
  await until(() => conversations.get(id).status === "idle");
  expect(conversations.get(id).usageLimit).not.toBeNull();
  expect(offered()).toBeUndefined();
});

test("a sandboxed conversation is offered only a fallback whose agent can run in the sandbox", () => {
  const offeredTo = (harness: HarnessId) => {
    const { store, conversations, startHost, launch } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare", harness }]);
    const { id } = store.insertConversation({ ...conversations.create("w1", launch), id: "sandboxed", inSandbox: true });
    store.appendEvent(id, { type: "user-message", text: "plan the parser" });
    store.appendEvent(id, { type: "error", message: NO_RESET_NAMED, usageLimit: { resetsAt: resetIn(2) }, endsTurn: true });
    const restarted = startHost();
    restarted.resumeAfterRestart([]);
    expect(restarted.get(id).usageLimit).not.toBeNull();
    return restarted.get(id).usageLimit?.fallbackProfileId;
  };
  expect(offeredTo("pi")).toBe("spare");
  expect(offeredTo("vibe")).toBeUndefined();
});

test("a turn a limit stopped before the wait was given up isn't taken up on another profile", async () => {
  const { conversations, agents, launch } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }]);
  agents[0]!.limitedUntil = resetIn(2);
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  conversations.stopWaitingForUsageLimit(id);

  await conversations.continueOnProfile(id, "spare");
  expect(conversations.get(id).profileId).toBe("work");
});

const OVERLOADED = "Internal error: API Error: 529 Overloaded. This is a server-side issue, usually temporary";
const UNAVAILABLE = "Internal error: API Error: 503 Service Unavailable";
const ANTIGRAVITY_UNAVAILABLE = "\n⚠ RPC failed: UNAVAILABLE (code 503): no capacity left for this model\n";
const BAD_REQUEST = "Internal error: API Error: 400 The model does not exist";

test("where a fallback could take over, a provider's error is tried once more first, and the queued messages wait for that turn", async () => {
  const { conversations, agents, told, launch, userMessages } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  work!.errors = [OVERLOADED];
  const { id } = conversations.create("w1", launch);
  const failed = conversations.send(id, "plan the parser", []);
  await conversations.send(id, "and its tests", [], { afterTurn: true });
  await failed;
  await until(() => work!.prompts.length === 3 && conversations.get(id).status === "idle");

  expect(work!.prompts.map((prompt) => prompt.at(-1))).toEqual(["plan the parser", CONTINUE, "and its tests"]);
  expect(userMessages(id)).toEqual(["plan the parser", CONTINUE, "and its tests"]);
  expect(conversations.get(id).fallbackAfterError).toBeUndefined();
  expect(told.filter(({ kind }) => kind === "error")).toEqual([]);
  expect(spare!.prompts).toEqual([]);
});

const latestErrorSeq = (store: Store, conversationId: string) => store.listEvents(conversationId).findLast(({ event }) => event.type === "error")!.seq;

test("when it fails again, the fallback is offered, and goes on with the failed turn when asked, as the person who asks", async () => {
  const { store, conversations, agents, told, launch, userMessages, move } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  work!.errors = [OVERLOADED, UNAVAILABLE];
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  await until(() => conversations.get(id).fallbackAfterError !== undefined);
  await settled();

  const errorSeq = latestErrorSeq(store, id);
  expect(work!.prompts).toHaveLength(2);
  expect(conversations.get(id)).toMatchObject({ profileId: "work", fallbackAfterError: { errorSeq, profileId: "spare" } });
  expect(told.filter(({ kind }) => kind === "error")).toHaveLength(1);

  await conversations.tryAgainOnProfile(id, errorSeq, "spare", "ada");
  await until(() => spare!.prompts.length === 1 && conversations.get(id).status === "idle");

  expect(conversations.get(id).profileId).toBe("spare");
  expect(conversations.get(id).fallbackAfterError).toBeUndefined();
  expect(userMessages(id)).toEqual(["plan the parser", CONTINUE, CONTINUE]);
  expect(store.listEvents(id).findLast(({ event }) => event.type === "user-message")?.event).toMatchObject({ authorId: "ada" });
  expect(move(id)).not.toHaveProperty("afterProviderError");
});

test("without asking, it goes on there after the second error, says why, and calls nobody", async () => {
  const { conversations, agents, told, launch, userMessages, move } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  work!.errors = [OVERLOADED, UNAVAILABLE];
  const { id } = conversations.create("w1", launch);
  const failed = conversations.send(id, "plan the parser", []);
  await conversations.send(id, "and its tests", [], { afterTurn: true });
  await failed;
  await until(() => spare!.prompts.length === 2 && conversations.get(id).status === "idle");

  expect(work!.prompts).toHaveLength(2);
  expect(conversations.get(id).profileId).toBe("spare");
  expect(userMessages(id)).toEqual(["plan the parser", CONTINUE, CONTINUE, "and its tests"]);
  expect(move(id)).toMatchObject({ profileName: "spare", from: { profileName: "work" }, afterProviderError: true });
  expect(move(id)).not.toHaveProperty("atUsageLimit");
  expect(told.filter(({ kind }) => kind === "error")).toEqual([]);
});

test("an error Antigravity gives as its reply is tried once more, then goes on elsewhere, too", async () => {
  const { conversations, agents, told, launch, userMessages, move, runsOnTheseAgents } = serviceOn([{ id: "work", harness: "antigravity", fallback: withoutAsking("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  const { handleSessionUpdate } = conversations as unknown as { handleSessionUpdate(notification: SessionNotification): void };
  work!.says = (sessionId, text) => handleSessionUpdate.call(conversations, { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
  work!.errorReplies = [ANTIGRAVITY_UNAVAILABLE, ANTIGRAVITY_UNAVAILABLE];
  const conversation = conversations.create("w1", launch);
  runsOnTheseAgents(conversation);
  const { id } = conversation;
  await conversations.send(id, "plan the parser", []);
  await until(() => spare!.prompts.length === 1 && conversations.get(id).status === "idle");

  expect(work!.prompts).toHaveLength(2);
  expect(userMessages(id)).toEqual(["plan the parser", CONTINUE, CONTINUE]);
  expect(move(id)).toMatchObject({ agent: "claude", afterProviderError: true });
  expect(told.filter(({ kind }) => kind === "error")).toEqual([]);
});

test("two failing providers don't hand a conversation back and forth, and your next message starts afresh", async () => {
  const { conversations, agents, launch, userMessages } = serviceOn([
    { id: "work", fallback: withoutAsking("spare") },
    { id: "spare", fallback: withoutAsking("work") },
  ]);
  const [work, spare] = agents;
  work!.errors = [OVERLOADED, OVERLOADED];
  spare!.errors = [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE];
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  await until(() => conversations.get(id).fallbackAfterError?.profileId === "work");
  await settled();
  expect(conversations.get(id).profileId).toBe("spare");
  expect([work!.prompts.length, spare!.prompts.length]).toEqual([2, 1]);

  await conversations.send(id, "write the parser", []);
  await until(() => work!.prompts.length === 3 && conversations.get(id).status === "idle");
  expect(spare!.prompts).toHaveLength(3);
  expect(userMessages(id)).toEqual(["plan the parser", CONTINUE, CONTINUE, "write the parser", CONTINUE, CONTINUE]);
});

test("an error that won't pass by itself, or one of a profile without a fallback, is left to the user", async () => {
  const { conversations, agents, told, launch } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  for (const [profileId, error] of [["work", BAD_REQUEST], ["spare", OVERLOADED]] as const) {
    const agent = profileId === "work" ? work! : spare!;
    agent.errors = [error];
    const { id } = conversations.create("w1", { ...launch, profileId });
    told.length = 0;
    await conversations.send(id, "plan the parser", []);
    await settled();

    expect(agent.prompts).toHaveLength(1);
    expect(conversations.get(id)).toMatchObject({ profileId });
    expect(conversations.get(id).fallbackAfterError).toBeUndefined();
    expect(told.filter(({ kind }) => kind === "error")).toHaveLength(1);
  }
});

test("a conversation a plugin started isn't tried again by itself, and only offers the fallback", async () => {
  const { conversations, agents, launch } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  work!.errors = [OVERLOADED];
  const { id } = conversations.create("w1", launch, undefined, undefined, {}, undefined, {}, undefined, { plugin: "routines" });
  await conversations.send(id, "tidy up", []);
  await settled();

  expect(conversations.get(id)).toMatchObject({ profileId: "work", fallbackAfterError: { profileId: "spare" } });
  expect(work!.prompts).toHaveLength(1);
  expect(spare!.prompts).toEqual([]);
});

test("after a host restart the failed turn still offers the fallback, but doesn't move there by itself", async () => {
  const { store, conversations, agents, launch, startHost } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }]);
  const [work, spare] = agents;
  work!.errors = [OVERLOADED, OVERLOADED];
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  await until(() => conversations.get(id).fallbackAfterError !== undefined);
  store.saveProfile({ ...store.findProfile("work")!, usageLimitFallback: withoutAsking("spare") });

  const restarted = startHost();
  restarted.resumeAfterRestart([]);
  await settled();

  expect(restarted.get(id)).toMatchObject({ profileId: "work", fallbackAfterError: { errorSeq: latestErrorSeq(store, id), profileId: "spare" } });
  expect(work!.prompts).toHaveLength(2);
  expect(spare!.prompts).toEqual([]);
});

test("a message of yours, a fresh context, going back before it or another profile leaves the offer behind, also after a host restart", async () => {
  const { store, conversations, agents, launch, startHost } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare", fallback: asks("work") }]);
  const [work, spare] = agents;
  const leftBehindBy = async (leave: (id: string) => Promise<unknown>) => {
    work!.errors = [OVERLOADED, OVERLOADED];
    const { id } = conversations.create("w1", launch);
    await conversations.send(id, "plan the parser", []);
    await until(() => conversations.get(id).fallbackAfterError !== undefined);
    await leave(id);
    await until(() => conversations.get(id).status === "idle");
    expect(conversations.get(id).fallbackAfterError).toBeUndefined();
    return id;
  };
  const firstMessageSeq = (id: string) => store.listEvents(id).find(({ event }) => event.type === "user-message")!.seq;

  const left = [
    await leftBehindBy((id) => conversations.send(id, "never mind", [])),
    await leftBehindBy((id) => conversations.send(id, "/clear", [])),
    await leftBehindBy((id) => conversations.rewind(id, firstMessageSeq(id))),
    await leftBehindBy((id) => conversations.setProfile(id, "spare")),
  ];
  const restarted = startHost();
  restarted.resumeAfterRestart([]);

  expect(left.map((id) => restarted.get(id).fallbackAfterError)).toEqual([undefined, undefined, undefined, undefined]);
  expect(spare!.prompts).toEqual([]);
});

test("an error left behind doesn't go on with another profile", async () => {
  const { store, conversations, agents, launch } = serviceOn([{ id: "work", fallback: asks("spare") }, { id: "spare" }]);
  agents[0]!.errors = [OVERLOADED, OVERLOADED];
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  await until(() => conversations.get(id).fallbackAfterError !== undefined);
  const errorSeq = latestErrorSeq(store, id);
  await conversations.send(id, "never mind", []);

  await conversations.tryAgainOnProfile(id, errorSeq, "spare");
  expect(conversations.get(id).profileId).toBe("work");
});

test("a fallback whose agent can't start leaves the failed turn on its profile, which goes on offering it", async () => {
  const { conversations, agents, launch, move } = serviceOn([{ id: "work", fallback: withoutAsking("spare") }, { id: "spare", harness: "pi" }]);
  const [work, spare] = agents;
  spare!.refusesSessions = true;
  work!.errors = [OVERLOADED, OVERLOADED];
  const { id } = conversations.create("w1", launch);
  await conversations.send(id, "plan the parser", []);
  await until(() => conversations.get(id).status === "error");
  await settled();

  expect(conversations.get(id)).toMatchObject({ profileId: "work", harness: "claude", statusDetail: CANT_GO_ON, fallbackAfterError: { profileId: "spare" } });
  expect(move(id)).toBeUndefined();
});
