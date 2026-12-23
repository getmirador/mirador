import type { Language } from "../../../shared/i18n/languages.ts";
import { chat as enChat } from "../../../web/i18n/en/chat.ts";
import { chat as esChat } from "../../../web/i18n/es/chat.ts";
import { chat as huChat } from "../../../web/i18n/hu/chat.ts";
import { chat as zhChat } from "../../../web/i18n/zh/chat.ts";
import { chat as deChat } from "../../../web/i18n/de/chat.ts";
import { computer as enComputer } from "../../../web/i18n/en/computer.ts";
import { computer as esComputer } from "../../../web/i18n/es/computer.ts";
import { computer as huComputer } from "../../../web/i18n/hu/computer.ts";
import { computer as zhComputer } from "../../../web/i18n/zh/computer.ts";
import { computer as deComputer } from "../../../web/i18n/de/computer.ts";
import { desktop as en } from "../../../web/i18n/en/desktop.ts";
import { desktop as es } from "../../../web/i18n/es/desktop.ts";
import { desktop as hu } from "../../../web/i18n/hu/desktop.ts";
import { desktop as zh } from "../../../web/i18n/zh/desktop.ts";
import { desktop as de } from "../../../web/i18n/de/desktop.ts";
import { problems as enProblems } from "../../../web/i18n/en/problems.ts";
import { problems as esProblems } from "../../../web/i18n/es/problems.ts";
import { problems as huProblems } from "../../../web/i18n/hu/problems.ts";
import { problems as zhProblems } from "../../../web/i18n/zh/problems.ts";
import { problems as deProblems } from "../../../web/i18n/de/problems.ts";
import type { NotificationWords } from "../../../web/notification-text.ts";

export type DesktopWords = typeof en;

const wordsIn: Record<Language, DesktopWords> = { en, hu, es, zh, de };

/** The desktop app's own text, in the language the page last told it; the page's dictionaries load their language from localStorage, so these are taken one by one. */
export const desktopWords = (language: Language = "en") => wordsIn[language];

const chatIn: Record<Language, NotificationWords["chat"]> = { en: enChat, hu: huChat, es: esChat, zh: zhChat, de: deChat };
const problemsIn: Record<Language, NotificationWords["problems"]> = { en: enProblems, hu: huProblems, es: esProblems, zh: zhProblems, de: deProblems };

const computerIn: Record<Language, NotificationWords["computer"]> = { en: enComputer, hu: huComputer, es: esComputer, zh: zhComputer, de: deComputer };

/** What a notification says, in the language the page last told the app. */
export const notificationWords = (language: Language = "en"): NotificationWords => ({ desktop: wordsIn[language], chat: chatIn[language], computer: computerIn[language], problems: problemsIn[language] });
