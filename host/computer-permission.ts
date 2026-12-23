import type * as acp from "@agentclientprotocol/sdk/unstable";
import { COMPUTER_LEAVES, type ComputerLeave } from "../shared/computer.ts";
import type { ComputerRequest } from "../shared/model.ts";
import type { ComputerAnswer } from "./computer/computer-control.ts";

/** For clients that don't know the request; the page words the options itself, by their ids. */
const OPTION_NAMES: Record<ComputerLeave, string> = {
  conversation: "Allow in this conversation",
  turn: "Allow until this turn ends",
  once: "Allow once",
};

/** The tool call of a computer request, which is the host's own; its title is for clients that don't know the request. */
export const computerToolCall = ({ app, wants }: ComputerRequest): acp.ToolCallUpdate => ({
  toolCallId: `computer-${crypto.randomUUID()}`,
  kind: "other",
  title: wants === "control" ? `Control ${app}` : `Bring ${app} to the front and use the mouse and keyboard`,
});

/** `allow_once` whatever it allows: an `allow_always` answer stops the sandboxes working in the folder. */
export const computerPermissionOptions = ({ wants }: ComputerRequest): acp.PermissionOption[] => [
  ...COMPUTER_LEAVES[wants].map((leave) => ({ optionId: leave, kind: "allow_once" as const, name: OPTION_NAMES[leave] })),
  { optionId: "deny", kind: "reject_once", name: "Deny" },
];

export function computerAnswerOf({ wants }: ComputerRequest, optionId: string | null): ComputerAnswer {
  if (optionId === null) return "withdrawn";
  return COMPUTER_LEAVES[wants].find((leave) => leave === optionId) ?? "denied";
}

export const isSameComputerRequest = (waiting: ComputerRequest, asked: ComputerRequest) =>
  waiting.wants === asked.wants && waiting.app.toLowerCase() === asked.app.toLowerCase();
