import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { ASK_FILE_EXTENSIONS, askFileTypeOf } from "../../shared/ask-files.ts";
import { questionsOf } from "../../shared/ask.ts";
import type { AskQuestion } from "../../shared/model.ts";
import { sandboxOfConversation } from "../sandbox/sandboxes.ts";
import type { Store } from "../store.ts";

interface PlayableFile {
  path: string;
  mimeType: string;
}

const isWithin = (root: string, file: string) => file.startsWith(root.endsWith(sep) ? root : root + sep);

const realpathOrNull = (path: string) => realpath(path).catch(() => null);

/**
 * The file an option names, relative to the folder its conversation works in, or null when there is none to play. An
 * agent in a sandbox names files of its workspace or the temporary folder alone, as in its replies.
 */
async function playableFile(store: Store, conversationId: string, file: string): Promise<PlayableFile | null> {
  const type = askFileTypeOf(file);
  const conversation = store.findConversation(conversationId);
  const folder = conversation && (conversation.worktree?.folder ?? store.findWorkspace(conversation.workspaceId)?.path);
  if (!type || !conversation || (!folder && !isAbsolute(file))) return null;
  const path = await realpathOrNull(folder ? resolve(folder, file) : file);
  if (path === null) return null;
  if (sandboxOfConversation(store, conversation) !== null) {
    const roots = await Promise.all([...(folder ? [folder] : []), tmpdir()].map(realpathOrNull));
    if (!roots.some((root) => root !== null && isWithin(root, path))) return null;
  }
  const found = await stat(path).catch(() => null);
  return found?.isFile() ? { path, mimeType: type.mimeType } : null;
}

/** Why the user couldn't play or see a file the questions' options name, for the agent to fix before it asks; null when they can. */
export async function askFilesProblem(store: Store, conversationId: string, questions: Pick<AskQuestion, "options">[]): Promise<string | null> {
  for (const { label, file } of questions.flatMap(({ options }) => options)) {
    if (!file) continue;
    if (!askFileTypeOf(file)) return `The file of ${label}, ${file}, isn't one the canvas can play or show. It takes ${ASK_FILE_EXTENSIONS.join(", ")}.`;
    if (!(await playableFile(store, conversationId, file))) return `The file of ${label}, ${file}, isn't there. Give a path from the folder you work in, or an absolute one.`;
  }
  return null;
}

/** The file of one option of a question on the conversation's canvas: a page names the option, so it reaches no other file. */
export async function askFileResponse(store: Store, conversationId: string, itemId: string, question: number, option: number): Promise<Response> {
  const item = store.findCanvasItem(itemId);
  const asked = item?.kind === "ask" && item.conversationId === conversationId ? questionsOf(item)[question]?.options[option]?.file : undefined;
  const playable = asked ? await playableFile(store, conversationId, asked) : null;
  if (!playable) return new Response("not found", { status: 404 });
  return new Response(Bun.file(playable.path), {
    headers: {
      "Content-Type": playable.mimeType,
      "Cache-Control": "private, no-cache",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
