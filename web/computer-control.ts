import { createContext, useContext } from "react";
import { mayAskForComputer } from "../shared/computer.ts";
import type { Conversation } from "../shared/model.ts";

/** Whether agents may control the computer the host runs on, as its owner set it up. */
export const ComputerIsOn = createContext(false);

/** Whether the conversation's agent can ask to control the computer. */
export const useMayAskForComputer = (conversation: Conversation) => useContext(ComputerIsOn) && mayAskForComputer(conversation);
