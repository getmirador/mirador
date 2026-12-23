import type { ComputerRequest } from "../shared/model.ts";
import type { computer } from "./i18n/en/computer.ts";

export type ComputerRequestWords = Pick<(typeof computer)["card"], ComputerRequest["wants"]>;

export const computerRequestTitle = ({ app, wants }: ComputerRequest, words: ComputerRequestWords) => words[wants](app);
