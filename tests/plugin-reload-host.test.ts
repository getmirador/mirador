import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvedGit } from "../host/git-environment.ts";
import { TOKEN_COOKIE, type ClientMessage, type ServerMessage } from "../shared/protocol.ts";
import { removeOnceFree } from "./remove-once-free.ts";
import { startUnitTestHost, type RunningUnitTestHost } from "./unit-test-host.ts";

const STEP_MS = 20_000;
const root = mkdtempSync(join(tmpdir(), "mirador-plugin-reload-"));
const dataDir = join(root, "data");
const plugin = join(dataDir, "plugins", "greet");
const manifest = (title: string) => JSON.stringify({ name: "greet", title, version: "1.0.0", api: 45, canvas: { host: "host.ts", view: "view.js" } });

let host: RunningUnitTestHost | undefined;
let page: WebSocket;
let token = "";
const received: ServerMessage[] = [];

type Message<Type extends ServerMessage["type"]> = Extract<ServerMessage, { type: Type }>;

async function came<Type extends ServerMessage["type"]>(type: Type, after = 0, matches: (message: Message<Type>) => boolean = () => true): Promise<Message<Type>> {
  const deadline = Date.now() + STEP_MS;
  while (Date.now() < deadline) {
    const found = received.slice(after).find((message): message is Message<Type> => message.type === type && matches(message as Message<Type>));
    if (found) return found;
    await Bun.sleep(20);
  }
  throw new Error(`No ${type} came; since then: ${received.slice(after).map((message) => message.type).join(", ")}`);
}

type Asked = Extract<ClientMessage, { type: "plugins.reload" | "plugins.remove" | "plugins.install" }>;

async function ask(message: Asked) {
  const after = received.length;
  page.send(JSON.stringify(message));
  const answer = await came("plugins.changed", after, ({ requestId }) => requestId === message.requestId);
  const listed = await came("plugins.listed", received.indexOf(answer));
  return { answer, listed, after };
}

beforeAll(async () => {
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "plugin.json"), manifest("Greet"));
  writeFileSync(join(plugin, "host.ts"), 'import { said } from "./words.ts";\nexport default { items: {}, tools: { greet: { description: said, input: { type: "object", properties: {} }, run: () => said } } };\n');
  writeFileSync(join(plugin, "words.ts"), 'export const said = "Greets.";\n');
  writeFileSync(join(plugin, "view.js"), "export default {};\n");
  host = await startUnitTestHost({ root, dataDir, env: { SHELL: "/bin/sh" } });
  token = readFileSync(join(dataDir, "browser-token"), "utf8").trim();
  const origin = `http://127.0.0.1:${host.port}`;
  page = new WebSocket(`ws://127.0.0.1:${host.port}/ws`, { headers: { Cookie: `${TOKEN_COOKIE}=${token}`, Origin: origin } } as unknown as string[]);
  page.addEventListener("message", (event) => received.push(JSON.parse(String(event.data)) as ServerMessage));
  await came("snapshot");
}, 90_000);

afterAll(async () => {
  page?.close();
  await host?.stop();
  await removeOnceFree(root);
});

test("a plugin is reloaded and removed without a restart, and one that broke says why while the old code runs on", async () => {
  expect((await came("snapshot")).pluginTitles).toMatchObject({ greet: "Greet" });

  writeFileSync(join(plugin, "plugin.json"), manifest("Greet anew"));
  const reloaded = await ask({ type: "plugins.reload", requestId: "reload", folder: "greet" });
  expect(reloaded.answer.problem).toBeNull();
  expect((await came("plugins.views", reloaded.after)).pluginTitles).toEqual({ greet: "Greet anew" });

  writeFileSync(join(plugin, "words.ts"), 'throw new Error("words broke");\nexport const said = "x";\n');
  const broken = await ask({ type: "plugins.reload", requestId: "broken", folder: "greet" });
  expect(broken.answer.problemAbout).toMatchObject({ code: "plugin-didnt-load", cause: "words broke" });
  expect(broken.listed.plugins).toMatchObject([{ folder: "greet", problem: "words broke", waitsForRestart: false, waitsBecause: null, earlierCodeRuns: true }]);

  const removed = await ask({ type: "plugins.remove", requestId: "remove", folder: "greet" });
  expect(removed.answer.problem).toBeNull();
  expect((await came("plugins.views", removed.after)).pluginTitles).toEqual({});
  expect(removed.listed.plugins).toEqual([]);
}, 90_000);

const repository = join(root, "repository");

function commitInRepository(words: string) {
  writeFileSync(join(repository, "words.ts"), words);
  const git = (...args: string[]) => {
    const done = Bun.spawnSync([resolvedGit(), "-C", repository, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { stderr: "pipe" });
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  };
  git("init", "--quiet", "-b", "main");
  git("add", ".");
  git("commit", "--quiet", "-m", "Change");
}

function createRepository() {
  mkdirSync(repository, { recursive: true });
  writeFileSync(join(repository, "plugin.json"), JSON.stringify({ name: "wave", title: "Wave", version: "1.0.0", api: 45, canvas: { host: "host.ts", view: "view.js" } }));
  writeFileSync(join(repository, "host.ts"), 'import { said } from "./words.ts";\nexport default { items: {}, tools: { wave: { description: said, input: { type: "object", properties: {} }, run: () => said } } };\n');
  writeFileSync(join(repository, "view.js"), "export default {};\n");
  commitInRepository('export const said = "Waves.";\n');
}

async function offered(message: { type: "plugins.offer"; url: string; branch: string } | { type: "plugins.offer-update"; folder: string }, requestId: string) {
  const after = received.length;
  page.send(JSON.stringify({ ...message, requestId }));
  const { offer, problem } = await came("plugins.offered", after, (answer) => answer.requestId === requestId);
  if (!offer) throw new Error(problem ?? "nothing offered");
  return offer.id;
}

const askAsCommandLine = async (path: string, body?: unknown) => {
  const answer = await fetch(`http://127.0.0.1:${host!.port}${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  return { ok: answer.ok, body: await answer.text() };
};

test("an install or an update that doesn't load says so, to the page and to the command line, and is listed all the same", async () => {
  createRepository();
  const installed = await ask({ type: "plugins.install", requestId: "install", offerId: await offered({ type: "plugins.offer", url: repository, branch: "main" }, "offer") });
  expect(installed.answer.problem).toBeNull();

  commitInRepository('throw new Error("wave broke");\nexport const said = "x";\n');
  const updated = await ask({ type: "plugins.install", requestId: "update", offerId: await offered({ type: "plugins.offer-update", folder: "wave" }, "offer-update") });
  expect(updated.answer.problemAbout).toMatchObject({ code: "plugin-didnt-load", cause: "wave broke" });
  expect(updated.listed.plugins).toMatchObject([{ folder: "wave", problem: "wave broke", earlierCodeRuns: true, waitsForRestart: false }]);
  expect(updated.listed.restartNeeded).toBe(false);

  const removedAgain = await ask({ type: "plugins.remove", requestId: "remove-wave", folder: "wave" });
  expect(removedAgain.answer.problem).toBeNull();
  const offer = JSON.parse((await askAsCommandLine("/settings-import/plugins", { repository, branch: "main" })).body) as { id: string };
  const fromCommandLine = await askAsCommandLine(`/settings-import/plugins/${offer.id}`);
  expect(fromCommandLine).toEqual({ ok: false, body: "The plugin didn't load: wave broke" });
}, 90_000);
