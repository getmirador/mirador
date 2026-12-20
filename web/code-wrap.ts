import { storedChoice } from "./stored-choice.ts";

export type CodeWrap = "scroll" | "wrap";

const codeWrap = storedChoice<CodeWrap>("mirador-code-wrap", ["scroll", "wrap"], "scroll");

export const setCodeWrap = codeWrap.set;

export const useCodeWrap = codeWrap.use;

export const otherCodeWrap = (wrap: CodeWrap): CodeWrap => (wrap === "wrap" ? "scroll" : "wrap");

/** A block's own choice, once its button picked one, outlasts later changes of the setting; until then it follows the setting. */
export const blockCodeWrap = (ownChoice: CodeWrap | null, setting: CodeWrap): CodeWrap => ownChoice ?? setting;
