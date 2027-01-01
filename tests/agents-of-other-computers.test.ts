import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askedFromCommandLine } from "../host/command-line-asks.ts";
import { DeviceService } from "../host/devices.ts";
import { DEVICE_ROUTES, THIS_MACHINE_ROUTES } from "../host/routes.ts";
import { Store } from "../host/store.ts";
import { PROBLEM_HEADER } from "../shared/host-problems.ts";
import type { Conversation, Device } from "../shared/model.ts";
import { AGENT_SESSION_HEADER, TOKEN_COOKIE, TOKEN_HEADER, type ServerMessage } from "../shared/protocol.ts";
import { removeOnceFree } from "./remove-once-free.ts";
import { startUnitTestHost, type RunningUnitTestHost } from "./unit-test-host.ts";

const root = mkdtempSync(join(tmpdir(), "mirador-agents-let-in-"));
const dataDir = join(root, "data");
const PERSON = { id: crypto.randomUUID(), name: "Mia", color: null };
let host: RunningUnitTestHost | undefined;
let port = 0;

const origin = () => `http://127.0.0.1:${port}`;

const withStore = <T>(work: (store: Store, devices: DeviceService) => T) => {
  const store = new Store(join(dataDir, "state.sqlite"));
  try {
    return work(store, new DeviceService(store));
  } finally {
    store.close();
  }
};

const admit = (name: string, personId?: string) => withStore((store, devices) => devices.admit(name, personId ?? store.ownerId()));
const listedDevice = (id: string): Device | undefined => withStore((store) => store.findDevice(id));
const letIn = (deviceId: string, value: boolean) => withStore((store) => store.setDeviceAgentsLetIn(deviceId, value));
const waitingSince = (deviceId: string) => listedDevice(deviceId)!.agentsAskedAt;

/** Every "/agents/" route with each of its methods, and what answers a device let in. */
const ANSWERED_WHEN_LET_IN: Record<string, number> = {
  "GET /agents/access": 200,
  "GET /agents/conversations": 200,
  "POST /agents/conversations": 400,
  "GET /agents/conversations/:conversationId": 400,
  "POST /agents/conversations/:conversationId/messages": 400,
  "GET /agents/conversations/:conversationId/reply": 400,
};

const agentRoutes = Object.entries(DEVICE_ROUTES)
  .filter(([path]) => path.startsWith("/agents/"))
  .flatMap(([path, methods]) => (methods === "any" ? ["GET", "POST"] : [...methods]).map((method) => ({ path, method })));

const ask = (path: string, method: string, headers: Record<string, string>) =>
  fetch(`${origin()}${path.replace(":conversationId", "no-such-conversation")}`, { method, headers, ...(method === "POST" && { body: "{}" }) });

const signedIn = (token: string) => ({ [TOKEN_HEADER]: token });
const refusedStatus = async (token: string) => (await ask("/agents/conversations", "GET", signedIn(token))).status;

async function answers(headers: Record<string, string>) {
  return Object.fromEntries(await Promise.all(agentRoutes.map(async ({ path, method }) => [`${method} ${path}`, (await ask(path, method, headers)).status] as const)));
}

const everyRoute = (status: number) => Object.fromEntries(agentRoutes.map(({ path, method }) => [`${method} ${path}`, status]));
const everyRouteButAccess = (status: number) => ({ ...everyRoute(status), "GET /agents/access": 200 });

class OwnPage {
  private readonly received: ServerMessage[] = [];

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => this.received.push(JSON.parse(String(event.data)) as ServerMessage));
  }

  static open(token: string) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: `${TOKEN_COOKIE}=${token}`, Origin: origin() } } as unknown as string[]);
    const page = new OwnPage(socket);
    return new Promise<OwnPage>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(page));
      socket.addEventListener("error", () => reject(new Error("The page could not connect.")));
    });
  }

  letIn(deviceId: string | string[], value: boolean) {
    return this.answered({ type: "device.set-agents-let-in", deviceId, letIn: value });
  }

  dismiss(deviceId: string) {
    return this.answered({ type: "device.dismiss-agents-asking", deviceId });
  }

  private async answered(message: object) {
    const mark = this.received.length;
    this.socket.send(JSON.stringify(message));
    for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(20)) {
      const answer = this.received.slice(mark).find(({ type }) => type === "devices.listed" || type === "error");
      if (answer) return answer;
    }
    throw new Error("The host did not answer.");
  }

  /** What each listing so far said of when the device began to wait. */
  waitsHeardOf(deviceId: string) {
    return this.received.flatMap((message) => (message.type === "devices.listed" ? message.devices.filter(({ id }) => id === deviceId).map(({ agentsAskedAt }) => agentsAskedAt) : []));
  }

  async hears(deviceId: string, since: number | null) {
    for (const deadline = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(20)) {
      if (this.waitsHeardOf(deviceId).at(-1) === since) return;
    }
    throw new Error("The page did not hear of it.");
  }

  close() {
    this.socket.close();
  }
}

beforeAll(async () => {
  mkdirSync(dataDir, { recursive: true });
  withStore((store) => store.insertPerson(PERSON));
  host = await startUnitTestHost({ root, dataDir });
  port = host.port;
}, 60_000);

afterAll(async () => {
  await host?.stop();
  await removeOnceFree(root);
}, 20_000);

describe("the routes another computer's agents ask", () => {
  test("are each listed here with what they answer", () => {
    expect(agentRoutes.map(({ path, method }) => `${method} ${path}`).toSorted()).toEqual(Object.keys(ANSWERED_WHEN_LET_IN).toSorted());
  });

  test("let a new device in nowhere but to ask whether it is let in", async () => {
    const { device, token } = admit("Mirador on New");

    expect(device.agentsLetIn).toBe(false);
    expect(listedDevice(device.id)?.agentsLetIn).toBe(false);
    expect(await answers(signedIn(token))).toEqual(everyRouteButAccess(403));
    expect(await (await ask("/agents/access", "GET", signedIn(token))).json()).toEqual({ letIn: false });
  });

  test("answer a device let in, until it is turned off or revoked", async () => {
    const { device, token } = admit("Mirador on Laptop");

    letIn(device.id, true);
    expect(await answers(signedIn(token))).toEqual(ANSWERED_WHEN_LET_IN);
    expect(await (await ask("/agents/access", "GET", signedIn(token))).json()).toEqual({ letIn: true });

    letIn(device.id, false);
    expect(await answers(signedIn(token))).toEqual(everyRouteButAccess(403));

    letIn(device.id, true);
    withStore((_, devices) => devices.revoke(device.id));
    expect(await answers(signedIn(token))).toEqual(everyRoute(401));
  });

  test("take the token of a device of the owner's only in its header", async () => {
    const { device, token } = admit("Mirador on Strict");
    letIn(device.id, true);
    const hostToken = readFileSync(join(dataDir, "browser-token"), "utf8").trim();

    expect(await answers({})).toEqual(everyRoute(401));
    expect(await answers({ Cookie: `${TOKEN_COOKIE}=${token}` })).toEqual(everyRoute(401));
    expect(await answers(signedIn(hostToken))).toEqual(everyRoute(401));
    expect(await answers({ Authorization: `Bearer ${hostToken}` })).toEqual(everyRoute(401));
  });

  test("answer no person's device, whatever it was set to", async () => {
    const { device, token } = admit("Mia's laptop", PERSON.id);
    letIn(device.id, true);

    for (const { path, method } of agentRoutes) {
      const response = await ask(path, method, signedIn(token));
      expect({ path, method, status: response.status, problem: decodeURIComponent(response.headers.get(PROBLEM_HEADER) ?? "") }).toEqual({ path, method, status: 403, problem: JSON.stringify({ code: "only-the-owner" }) });
    }
  });

  test("answer no page, which sends an Origin or a Sec-Fetch-Site, though it holds the token", async () => {
    const { device, token } = admit("Mirador on Paged");
    letIn(device.id, true);

    expect(await answers({ ...signedIn(token), Origin: origin() })).toEqual(everyRoute(403));
    expect(await answers({ ...signedIn(token), "Sec-Fetch-Site": "same-origin" })).toEqual(everyRoute(403));
  });

  test("read no more of a task than it may hold, though its length isn't told ahead", async () => {
    const { device, token } = admit("Mirador on Chatty");
    letIn(device.id, true);
    let sent = 0;
    const endless = new ReadableStream({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(64 * 1024).fill(32));
        if (sent === 1_000) controller.close();
      },
    });

    const response = await fetch(`${origin()}/agents/conversations`, { method: "POST", headers: signedIn(token), body: endless });

    expect({ status: response.status, text: await response.text() }).toEqual({ status: 400, text: "The task is too long: at most 64 KB, with what goes with it." });
    expect(sent).toBeLessThan(1_000);
  });

  test("answer nothing under a name that was pointed at this computer", async () => {
    const { device, token } = admit("Mirador on Rebound");
    letIn(device.id, true);

    expect(await answers({ ...signedIn(token), Host: `rebound.example.com:${port}` })).toEqual(everyRoute(403));
  });
});

describe("letting a computer's agents in", () => {
  test("can't be done from that computer itself, only from another device of the owner's; turning it off can", async () => {
    const laptop = admit("Mirador on Sly");
    const phone = admit("Phone");
    const itself = await OwnPage.open(laptop.token);
    const another = await OwnPage.open(phone.token);

    for (const itsId of [laptop.device.id, [laptop.device.id]]) {
      expect(await itself.letIn(itsId, true)).toMatchObject({ type: "error", problem: { code: "agents-let-in-from-itself" } });
    }
    expect(listedDevice(laptop.device.id)?.agentsLetIn).toBe(false);

    expect(await another.letIn(laptop.device.id, true)).toMatchObject({ type: "devices.listed" });
    expect(listedDevice(laptop.device.id)?.agentsLetIn).toBe(true);

    expect(await itself.letIn(laptop.device.id, false)).toMatchObject({ type: "devices.listed" });
    expect(listedDevice(laptop.device.id)?.agentsLetIn).toBe(false);
    itself.close();
    another.close();
  });

  test("changes no person's device", async () => {
    const owners = admit("Phone");
    const persons = admit("Mia's laptop", PERSON.id);
    const page = await OwnPage.open(owners.token);

    await page.letIn(persons.device.id, true);

    expect(listedDevice(persons.device.id)?.agentsLetIn).toBe(false);
    page.close();
  });
});

describe("a computer whose agents were refused", () => {
  test("waits from the first refusal on, which the owner's page hears of once", async () => {
    const laptop = admit("Mirador on Knocking");
    const page = await OwnPage.open(admit("Phone").token);
    await page.hears(laptop.device.id, null);
    const before = Date.now();

    expect(await refusedStatus(laptop.token)).toBe(403);
    const since = waitingSince(laptop.device.id)!;
    expect(since).toBeGreaterThanOrEqual(before);
    await Bun.sleep(5);
    expect(await refusedStatus(laptop.token)).toBe(403);
    expect(waitingSince(laptop.device.id)).toBe(since);

    await page.hears(laptop.device.id, since);
    await page.letIn(laptop.device.id, false);

    const heard = page.waitsHeardOf(laptop.device.id);
    expect(heard.filter((at) => at !== null)).toEqual([since]);
    expect(heard.at(-1)).toBeNull();
    page.close();
  });

  test("is not marked by asking whether it is let in, by a page, or by a person's device", async () => {
    const laptop = admit("Mirador on Looking");
    const persons = admit("Mirador on Mia's desk", PERSON.id);

    await ask("/agents/access", "GET", signedIn(laptop.token));
    await ask("/agents/conversations", "GET", { ...signedIn(laptop.token), Origin: origin() });
    await ask("/agents/conversations", "GET", signedIn(persons.token));

    expect([laptop, persons].map(({ device }) => waitingSince(device.id))).toEqual([null, null]);
  });

  test("stops waiting at either answer, also at the one it gives about itself against being let in", async () => {
    const laptop = admit("Mirador on Answered");
    const itself = await OwnPage.open(laptop.token);
    const another = await OwnPage.open(admit("Phone").token);

    for (const [page, value] of [[another, true], [another, false], [itself, false]] as const) {
      letIn(laptop.device.id, false);
      await refusedStatus(laptop.token);
      const since = waitingSince(laptop.device.id);
      expect(since).not.toBeNull();
      await page.hears(laptop.device.id, since);

      await page.letIn(laptop.device.id, value);

      expect(waitingSince(laptop.device.id)).toBeNull();
    }
    itself.close();
    another.close();
  });

  test("stops waiting when dismissed, also from itself, which takes no leave back that was given meanwhile", async () => {
    const laptop = admit("Mirador on Dismissed");
    const itself = await OwnPage.open(laptop.token);
    await refusedStatus(laptop.token);
    await itself.hears(laptop.device.id, waitingSince(laptop.device.id));

    await itself.dismiss(laptop.device.id);
    expect(listedDevice(laptop.device.id)).toMatchObject({ agentsLetIn: false, agentsAskedAt: null });

    letIn(laptop.device.id, true);
    await itself.dismiss(laptop.device.id);
    expect(listedDevice(laptop.device.id)).toMatchObject({ agentsLetIn: true, agentsAskedAt: null });
    itself.close();
  });
});

const commandLine = [process.execPath, join(import.meta.dir, "..", "host", "cli.ts"), "let-agents-in"];

/** Runs `mirador let-agents-in` in a terminal, answering each question by the computer it is about. */
async function letAgentsInTyping(answerFor: Record<string, string>) {
  let output = "";
  let answered = 0;
  const child = Bun.spawn(commandLine, {
    env: { ...process.env, MIRADOR_DATA_DIR: dataDir },
    terminal: {
      cols: 200,
      rows: 50,
      data: (terminal, bytes) => {
        output += new TextDecoder().decode(bytes);
        const questions = output.split("Enter to leave it as it is:").length - 1;
        if (questions === answered) return;
        answered = questions;
        const about = [...output.matchAll(/^(.+?): its agents /gm)].at(-1)![1]!;
        terminal.write(`${answerFor[about] ?? ""}\r`);
      },
    },
  });
  expect(await child.exited).toBe(0);
  return output;
}

describe("mirador let-agents-in", () => {
  test("asks about each computer of the owner's that runs Mirador, and nothing else", async () => {
    const [laptop, desk, attic] = [admit("Mirador on Laptop"), admit("Mirador on Desk"), admit("Mirador on Attic")];
    const persons = admit("Mirador on Mia's laptop", PERSON.id);
    letIn(desk.device.id, true);
    letIn(attic.device.id, true);

    const output = await letAgentsInTyping({ "Mirador on Laptop": "y", "Mirador on Desk": "n" });

    expect(output).toContain("Mirador on Laptop: its agents are not let in.");
    expect(output).toContain("Mirador on Attic: its agents are let in.");
    expect(output).not.toContain("Mia's laptop");
    expect(output).not.toContain("Phone");
    expect([laptop, desk, attic, persons].map(({ device }) => listedDevice(device.id)?.agentsLetIn)).toEqual([true, false, true, false]);
  });

  test("says of a computer whose agents were refused when they asked, and of no other, until it is answered", async () => {
    const waiting = admit("Mirador on Waiting");
    admit("Mirador on Silent");
    await refusedStatus(waiting.token);

    const output = await letAgentsInTyping({});

    expect(output).toMatch(/Mirador on Waiting: its agents are not let in\.\r\nThey asked to be let in [^\r\n]+\.\r\n/);
    expect(output).toMatch(/Mirador on Silent: its agents are not let in\.\r\nLet its agents use/);

    await letAgentsInTyping({ "Mirador on Waiting": "n" });

    expect(waitingSince(waiting.device.id)).toBeNull();
  });

  test("refuses to run without a terminal, as it can't ask there", () => {
    const result = Bun.spawnSync(commandLine, { env: { ...process.env, MIRADOR_DATA_DIR: dataDir }, stdin: Buffer.from("y\n") });
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toBe("mirador let-agents-in: run it in a terminal, as it asks about each computer\n");
  });
});

const insertConversation = (id: string, fields: Partial<Conversation> = {}) =>
  withStore((store) =>
    store.insertConversation({
      id,
      workspaceId: "w1",
      harness: "claude",
      profileId: "",
      title: id,
      titleSetByUser: true,
      acpSessionId: `session-of-${id}`,
      askMode: "wait",
      bypassPermissions: false,
      status: "idle",
      statusDetail: null,
      openInTerminal: null,
      contextUsage: null,
      queuedMessages: [],
      usageLimit: null,
      jobWaits: [],
      planUsageAlerts: [],
      asyncTasks: [],
      scheduledTasks: [],
      waitingFor: null,
      pendingRequest: null,
      lastWords: null,
      activity: null,
      configOptions: [],
      createdAt: 1,
      updatedAt: 1,
      ...fields,
    }),
  );

function insertDelegatedBy(callerId: string, id: string) {
  insertConversation(id);
  withStore((store) => store.recordStartedBy(id, { conversationId: callerId, plugin: "delegate" }));
}

const typed = (conversationId: string, text: string, fromScript?: true) =>
  withStore((store) => store.appendEvent(conversationId, { type: "user-message", text, ...(fromScript && { fromScript }) }));

/** Every route of this computer's about the other ones, with each of its methods. */
const otherComputerRoutes = Object.entries(THIS_MACHINE_ROUTES)
  .filter(([path]) => path.startsWith("/command-line/machines"))
  .flatMap(([path, methods]) => (methods === "any" ? ["GET", "POST"] : [...methods]).map((method) => ({ path, method })));

async function askAboutOtherComputers(path: string, method: string, session?: string) {
  const response = await fetch(`${origin()}${path.replace(":machine", "GamerStation").replace(":conversationId", "c")}`, {
    method,
    headers: { Authorization: `Bearer ${readFileSync(join(dataDir, "browser-token"), "utf8").trim()}`, ...(session && { [AGENT_SESSION_HEADER]: session }) },
    ...(method === "POST" && { body: JSON.stringify({ task: "Hello", workspace: "w" }) }),
  });
  return { status: response.status, text: await response.text() };
}

describe("an agent asking about the user's other computers", () => {
  const NOT_JOINED = { status: 400, text: "No other computer of the user's is joined to this Mirador." };

  beforeAll(() => {
    withStore((store) => store.insertWorkspace({ id: "w1", name: "project", path: root, defaultLaunch: { harness: "claude", profileId: "" }, createdAt: 1 }));
    insertConversation("ordinary");
    insertConversation("of-a-room", { roomId: "r1" });
    insertConversation("sandboxed", { inSandbox: true });
    insertConversation("side-chat", { sideChatOf: "ordinary" });
    insertConversation("asked");
    typed("asked", askedFromCommandLine("Ask the third computer", "Mirador on Laptop"), true);
    insertDelegatedBy("asked", "delegated-by-asked");
    insertDelegatedBy("ordinary", "delegated-by-ordinary");
    insertDelegatedBy("deleted", "delegated-by-a-deleted-one");
    insertConversation("asked-then-the-owner-went-on");
    typed("asked-then-the-owner-went-on", askedFromCommandLine("Look"), true);
    withStore((store) => store.appendEvent("asked-then-the-owner-went-on", { type: "turn-end", stopReason: "end_turn" }));
    typed("asked-then-the-owner-went-on", "Now ask there");
  });

  test("is answered in an ordinary conversation, one it delegated to, one the owner went on in after an ask, and outside Mirador", async () => {
    const answered = ["ordinary", "delegated-by-ordinary", "delegated-by-a-deleted-one", "asked-then-the-owner-went-on", "no-conversation"].map((id) => `session-of-${id}`);
    for (const session of [undefined, ...answered]) {
      expect(await askAboutOtherComputers("/command-line/machines", "GET", session), session).toEqual({ status: 200, text: "[]" });
    }
    for (const { path, method } of otherComputerRoutes.filter(({ path }) => path !== "/command-line/machines")) {
      expect(await askAboutOtherComputers(path, method, "session-of-ordinary"), `${method} ${path}`).toEqual(NOT_JOINED);
    }
  });

  test("is refused on every route for a room, a sandbox, a side chat, a task of another's and what that delegated", async () => {
    const taskOfAnothers = "A task of `mirador ask` isn't passed on to the user's other computers. Say in your answer what needs asking there.";
    const refusals = {
      "of-a-room": "An agent working for a room doesn't ask the user's other computers.",
      sandboxed: "An agent in a sandbox doesn't ask the user's other computers.",
      "side-chat": "A side chat doesn't ask the user's other computers.",
      asked: taskOfAnothers,
      "delegated-by-asked": taskOfAnothers,
    };
    for (const [conversationId, refusal] of Object.entries(refusals)) {
      for (const { path, method } of otherComputerRoutes) {
        expect(await askAboutOtherComputers(path, method, `session-of-${conversationId}`), `${conversationId}: ${method} ${path}`).toEqual({ status: 400, text: refusal });
      }
    }
  });
});
