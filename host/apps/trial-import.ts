/**
 * Imports a plugin's host files in a process of its own, and writes to the result file which of its modules that loaded,
 * or why it couldn't. A file rather than a pipe, which whatever the plugin prints or starts could garble or hold open.
 */
import { realpathSync, writeFileSync } from "node:fs";
import { sep } from "node:path";
import type { TrialResult } from "./fresh-import.ts";

const [resultFile, folder, ...hostFiles] = process.argv.slice(2) as [string, string, ...string[]];

/** A syntax error says where it is, and several at once arrive as one error that only counts them. */
function reasonOf(error: unknown) {
  const first = (error instanceof AggregateError ? (error.errors[0] ?? error) : error) as { message?: unknown; position?: { file: string; line: number } | null };
  const message = typeof first?.message === "string" ? first.message : String(first);
  return first?.position ? `${message} (${first.position.file}:${first.position.line})` : message;
}

/** What a module starts without awaiting it, and rejects, would end Mirador rather than fail the import. */
const rejectionsReported = () => new Promise((resolve) => setTimeout(resolve, 0));

function answer(result: TrialResult): never {
  writeFileSync(resultFile, JSON.stringify(result));
  process.exit(0);
}

process.on("uncaughtException", (error) => answer({ failed: reasonOf(error) }));
process.on("unhandledRejection", (error) => answer({ failed: reasonOf(error) }));

try {
  for (const file of hostFiles) await import(file);
  await rejectionsReported();
} catch (error) {
  answer({ failed: reasonOf(error) });
}
const inside = `${realpathSync(folder)}${sep}`;
answer({ loaded: Object.keys(require.cache).filter((module) => module.startsWith(inside)) });
