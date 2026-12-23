import { createContext, useContext } from "react";
import type { ComputerStatus } from "../shared/computer-setup.ts";
import { worksForARoom, type Conversation } from "../shared/model.ts";

export const isComputerOn = ({ driver, on }: ComputerStatus) => driver.state === "installed" && on;

/** Whether agents may control the computer the host runs on, as its owner set it up. */
export const ComputerIsOn = createContext(false);

/** Whether the conversation's agent can ask to control the computer: the host refuses the others. */
export function useMayAskForComputer({ sideChatOf, sideChatMayChangeFiles, inSandbox, ...conversation }: Conversation) {
  const isOn = useContext(ComputerIsOn);
  const onlyReads = sideChatOf !== undefined && !sideChatMayChangeFiles;
  return isOn && !onlyReads && !inSandbox && !worksForARoom(conversation);
}
