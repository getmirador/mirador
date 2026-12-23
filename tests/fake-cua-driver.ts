/**
 * Stands in for cua-driver in tests: `mcp` speaks MCP on its pipes, and `serve` and `stop` treat a daemon as the macOS
 * build does. Beside the tools that try the pipes themselves it has a desktop with Notes, a browser and Mirador open. What
 * it is run with and asked goes to the file FAKE_DRIVER_LOG names, and FAKE_DRIVER_GRANTS names a file with what macOS allows it.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { connect, createServer } from "node:net";
import { createInterface } from "node:readline";
import { DESKTOP_TOOLS, FakeDesktop, listingOf, NEEDS_FOREGROUND, windowOf } from "./fake-desktop.ts";

interface Request {
  id?: number;
  method?: string;
  params?: { name: string; arguments: Record<string, unknown> };
}

const [mode, ...args] = process.argv.slice(2);
const option = (name: string) => args[args.indexOf(name) + 1]!;
const DRIVER_VARIABLES = /^(cua_|do_not_track|display|wayland_|xauthority|xdg_|swaysock|niri_|hyprland_|home$)/i;
const HELD_FOR_MS = 60_000;

const log = (entry: object) => process.env.FAKE_DRIVER_LOG && appendFileSync(process.env.FAKE_DRIVER_LOG, `${JSON.stringify({ mode, pid: process.pid, ...entry })}\n`);
const started = () => log({ args, cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([name]) => DRIVER_VARIABLES.test(name))) });
const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const text = (value: string) => ({ type: "text", text: value });
const image = (data: string) => ({ type: "image", data, mimeType: "image/png" });

const tools: Record<string, (args: Record<string, unknown>, id: number) => unknown> = {
  report: (given) => ({ content: [text("one"), image("aGk="), text("two")], structuredContent: given }),
  refuse: () => ({ isError: true, content: [text("no such window")] }),
  pid: () => ({ structuredContent: { pid: process.pid } }),
  wait: async ({ ms, label }) => {
    await Bun.sleep(ms as number);
    log({ finished: label });
    return { content: [text(label as string)] };
  },
  hang: () => Bun.sleep(HELD_FOR_MS),
  crash: () => {
    writeSync(2, "starting\nthe display went away\n");
    process.exit(3);
  },
  leave: () => {
    setTimeout(() => process.exit(0), 50);
    return {};
  },
  chatter: (_, id) => {
    process.stdout.write("not json\n[1]\nnull\n");
    send({ method: "notifications/progress", params: {} });
    send({ id, method: "sampling/createMessage", params: {} });
    return { content: [text("done")] };
  },
  screenshot: () => ({ content: [text("é🖥".repeat(100_000)), image("A".repeat(3_000_000))] }),
};

const desktop = new FakeDesktop();
desktop.apps = [listingOf("Notes", { pid: 10, bundle_id: "com.apple.Notes" }), listingOf("Google Chrome", { pid: 20, bundle_id: "com.google.Chrome" })];
desktop.windows = [windowOf(1, "Notes", "Shopping", { pid: 10 }), windowOf(2, "Google Chrome", "Bank", { pid: 20 }), windowOf(3, "Google Chrome", "Mirador", { pid: 20 })];
desktop.refuses.scroll = NEEDS_FOREGROUND;

async function onDesktop(name: string, args: Record<string, unknown>) {
  const grants = process.env.FAKE_DRIVER_GRANTS;
  if (grants && existsSync(grants)) desktop.grants = JSON.parse(readFileSync(grants, "utf8"));
  const { isError, text: said, images, data } = await desktop.call(name, args);
  return { isError, content: [text(said), ...images.map(({ data: shot, mimeType }) => ({ type: "image", data: shot, mimeType }))], structuredContent: data };
}

async function answer({ id, method, params }: Request) {
  if (method === "initialize") {
    log({ initialize: params });
    if (process.env.FAKE_DRIVER_SILENT) return;
    return send({ id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } } });
  }
  const tool = tools[params!.name];
  if (DESKTOP_TOOLS.has(params!.name)) return send({ id, result: await onDesktop(params!.name, params!.arguments) });
  if (!tool) return send({ id, error: { code: -32602, message: `Unknown tool: ${params!.name}` } });
  send({ id, result: await tool(params!.arguments, id!) });
}

/** Lines are read as they come, and answered one at a time, as cua-driver answers them. */
async function speakMcp() {
  started();
  let turn: Promise<unknown> = Promise.resolve();
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line) as Request;
    if (!message.method) log({ answered: message });
    else if (message.id === undefined) log({ notified: message.method });
    else {
      if (message.params?.name) log({ received: message.params.arguments.label ?? message.params.name });
      turn = turn.then(() => answer(message));
    }
  }
  await turn;
}

function serve() {
  started();
  if (process.env.FAKE_SERVE_FAILS) process.exit(2);
  spawn(process.execPath, [import.meta.path, "daemon", ...args], { detached: true, stdio: "ignore" }).unref();
}

function runDaemon() {
  log({});
  const server = createServer((client) => {
    client.on("error", () => {});
    client.on("data", (data) => {
      if (String(data) !== `stop ${process.pid}`) return client.end();
      server.close();
      client.end();
      process.exit(0);
    });
  });
  server.listen(option("--socket"), () => setTimeout(() => writeFileSync(option("--pid-file"), String(process.pid)), 50));
  setTimeout(() => process.exit(1), HELD_FOR_MS);
}

function askToStop() {
  log({ args });
  const client = connect(option("--socket"), () => client.write(`stop ${option("--expected-pid")}`));
  client.on("close", () => process.exit(0));
  client.on("error", () => process.exit(1));
}

if (mode === "mcp") await speakMcp();
else if (mode === "serve") serve();
else if (mode === "daemon") runDaemon();
else if (mode === "stop") askToStop();
