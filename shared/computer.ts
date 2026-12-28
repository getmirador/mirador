import type { ToolCallContent, ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";
import { worksForARoom, type ComputerRequest, type Conversation } from "./model.ts";

/** How long the user's yes lasts: for one action, until the turn ends, or for the whole conversation. */
export type ComputerLeave = "once" | "turn" | "conversation";

/** What the user may choose from, the usual choice first. */
export const COMPUTER_LEAVES: Record<ComputerRequest["wants"], ComputerLeave[]> = {
  control: ["conversation"],
  foreground: ["turn", "once", "conversation"],
};

/** What the computer YOLO approves without asking; nothing else says which requests those are. */
export const computerYoloCovers = ({ wants }: ComputerRequest): boolean => wants === "control";

/** Whether the host would let the conversation's agent ask to control the computer, once that is on: it refuses the others. */
export const mayAskForComputer = ({ sideChatOf, sideChatMayChangeFiles, inSandbox, ...conversation }: Conversation): boolean =>
  !(sideChatOf !== undefined && !sideChatMayChangeFiles) && !inSandbox && !worksForARoom(conversation);

export const computerShotPath = (conversationId: string, shotId: string): string => `/computer-shots/${conversationId}/${shotId}`;

/** Whether the path is one `computerShotPath` made, and no other the page or the host might be led to. */
export const isComputerShotPath = (uri: string | null | undefined): boolean => /^\/computer-shots\/[\w-]+\/[\w-]+$/.test(uri ?? "");

/** The host leaves it on every report of a computer tool's call, as an agent names the tool in the first one alone. */
export const COMPUTER_TOOL_META_KEY = "mirador/computerTool";

export const isComputerToolReport = (update: ToolCallUpdate): boolean => update._meta?.[COMPUTER_TOOL_META_KEY] === true;

export const isComputerShot = (item: ToolCallContent): boolean => item.type === "content" && item.content.type === "image" && isComputerShotPath(item.content.uri);
