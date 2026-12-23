import type { ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";
import { mcpToolNameOf, titleWithoutChildSession } from "../../shared/tool-title.ts";
import { CANVAS_SERVER_NAME } from "../acp/harnesses.ts";
import { UNPROMPTED_CANVAS_TOOLS } from "./tool-names.ts";

/**
 * A canvas tool's name as each agent titles its call: `mcp__canvas__ask` in Claude Code, `canvas_ask` in opencode,
 * `canvas-ask` in Copilot, `mcp.canvas.ask` in Codex. Codex and Antigravity name the tool apart from the title, as
 * `mcp__canvas__ask` once read.
 */
const CANVAS_TOOL_TITLE = new RegExp(`^(?:mcp__${CANVAS_SERVER_NAME}__|mcp_${CANVAS_SERVER_NAME}\\.|${CANVAS_SERVER_NAME}__|${CANVAS_SERVER_NAME}_|${CANVAS_SERVER_NAME}-|mcp\\.${CANVAS_SERVER_NAME}\\.)(.+)$`);

/**
 * The canvas tool a permission request is for, if any. Copilot asks with the bare tool name ("ping") after reporting
 * the call as "canvas-ping", so the reports of the same tool call are read too; a bare title alone never counts. A call
 * of another kind, such as a shell command titled with its command line, is never a canvas tool.
 */
export function canvasToolAskedFor(request: ToolCallUpdate, reports: ToolCallUpdate[]): string | null {
  const calls = [request, ...reports];
  const titledAsAnotherKind = calls.some(({ kind }) => kind && kind !== "other");
  return firstCanvasTool(calls, (call) => mcpToolNameOf(call) ?? (titledAsAnotherKind ? null : call.title));
}

/** The canvas tool a call names itself after, whatever kind it says it is: for what must not be missed, never for allowing it. */
export const canvasToolTitled = (calls: ToolCallUpdate[]) => firstCanvasTool(calls, (call) => mcpToolNameOf(call) ?? titleWithoutChildSession(call));

const firstCanvasTool = (calls: ToolCallUpdate[], nameOf: (call: ToolCallUpdate) => string | null | undefined): string | null =>
  calls.map((call) => CANVAS_TOOL_TITLE.exec(nameOf(call) ?? "")?.[1]).find(Boolean) ?? null;

/** Claude Code pre-allows these in the session's allowed tools; the other agents are asked, so the host answers for them. */
export const isPreAllowedCanvasTool = (tool: string | null, pluginToolNames: string[]) =>
  tool !== null && (UNPROMPTED_CANVAS_TOOLS.includes(tool) || pluginToolNames.includes(tool));
