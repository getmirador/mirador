import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askFileResponse, askFilesProblem } from "../host/canvas/ask-files.ts";
import { Store } from "../host/store.ts";
import { askFileTypeOf, askFileUrl } from "../shared/ask-files.ts";
import type { AskItem, AskOption } from "../shared/model.ts";
import { storeWithConversation } from "./canvas-plugin-host.ts";

const root = mkdtempSync(join(tmpdir(), "mirador-ask-files-"));
const project = join(root, "project");
mkdirSync(join(project, "takes"), { recursive: true });
writeFileSync(join(project, "takes", "one.wav"), "RIFF one");
writeFileSync(join(project, "notes.txt"), "private");
mkdirSync(join(project, "folder.mp3"));
writeFileSync(join(root, "outside.mp3"), "outside");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const storeIn = (folder: string): Store => storeWithConversation(":memory:", { id: "wt1", root: folder, folder, branch: "takes" });

const asked = (options: AskOption[]): AskItem => ({ id: "q1", conversationId: "c1", kind: "ask", title: "Which?", question: "Which?", options, status: "waiting", createdAt: 1 }) as AskItem;

const two = (file: string): AskOption[] => [{ label: "Take 1", file }, { label: "None" }];

describe("the file of an option", () => {
  test("is known by its name for a sound, a video or a picture, and nothing else", () => {
    expect(askFileTypeOf("takes/One.WAV")).toEqual({ kind: "audio", mimeType: "audio/wav" });
    expect(askFileTypeOf("clip.mp4")?.kind).toBe("video");
    expect(askFileTypeOf("C:\\shots\\a.png")?.kind).toBe("image");
    for (const other of ["notes.txt", "page.html", "drawing.svg", "mp3", "takes.mp3/readme", "x.constructor", ""]) expect(askFileTypeOf(other), other).toBeNull();
  });

  test("is found from the folder the conversation works in, or by an absolute path", async () => {
    const store = storeIn(project);
    expect(await askFilesProblem(store, "c1", [{ options: two("takes/one.wav") }])).toBeNull();
    expect(await askFilesProblem(store, "c1", [{ options: two(join(root, "outside.mp3")) }])).toBeNull();
    expect(await askFilesProblem(store, "c1", [{ options: two("") }]), "a model that fills in every field").toBeNull();
  });

  test("the agent hears which one the user couldn't play, before the question is asked", async () => {
    const store = storeIn(project);
    expect(await askFilesProblem(store, "c1", [{ options: two("takes/one.wav") }, { options: two("takes/two.wav") }])).toBe(
      "The file of Take 1, takes/two.wav, isn't there. Give a path from the folder you work in, or an absolute one.",
    );
    expect(await askFilesProblem(store, "c1", [{ options: two("folder.mp3") }])).toContain("isn't there");
    expect(await askFilesProblem(store, "c1", [{ options: two("notes.txt") }])).toContain("isn't one the canvas can play or show. It takes mp3, wav,");
  });

  test("is served for the option that names it, and for nothing else", async () => {
    const store = storeIn(project);
    store.saveCanvasItem(asked([{ label: "Take 1", file: "takes/one.wav" }, { label: "Notes", file: "notes.txt" }, { label: "None" }]));
    const served = await askFileResponse(store, "c1", "q1", 0, 0);
    expect(served.status).toBe(200);
    expect(served.headers.get("Content-Type")).toBe("audio/wav");
    expect(served.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(await served.text()).toBe("RIFF one");
    for (const [conversationId, itemId, question, option] of [["c1", "q1", 0, 1], ["c1", "q1", 0, 2], ["c1", "q1", 0, 9], ["c1", "q1", 1, 0], ["c1", "q1", NaN, 0], ["c1", "gone", 0, 0], ["c2", "q1", 0, 0]] as const) {
      expect((await askFileResponse(store, conversationId, itemId, question, option)).status, `${conversationId} ${itemId} ${question} ${option}`).toBe(404);
    }
  });

  test("its address names the option, not the file", () => {
    expect(askFileUrl("c1", "q1", 0, 2)).toBe("/conversations/c1/ask-files/q1/0/2");
  });
});
