import { canvas } from "./canvas.ts";
import { chat } from "./chat.ts";
import { computer } from "./computer.ts";
import { dictation } from "./dictation.ts";
import { hints, statusHints, waitingHints } from "./hints.ts";
import { labels } from "./labels.ts";
import { revert } from "./revert.ts";
import { settings } from "./settings.ts";
import { shell } from "./shell.ts";
import { terminals } from "./terminals.ts";
import { devices } from "./devices.ts";
import { voice } from "./voice.ts";
import { media } from "./media.ts";
import { profiles } from "./profiles.ts";
import { plugins } from "./plugins.ts";
import { desktop } from "./desktop.ts";
import { problems } from "./problems.ts";
import { reminders } from "./reminders.ts";
import { sideChat } from "./side-chat.ts";
import { rooms } from "./rooms.ts";
import { emojis } from "./emojis.ts";
import { shares } from "./shares.ts";
import { guidedStart } from "./guided-start.ts";

export const en = { hints, waitingHints, statusHints, labels, settings, chat, computer, revert, dictation, shell, canvas, terminals, devices, voice, media, profiles, plugins, desktop, problems, reminders, sideChat, rooms, emojis, shares, guidedStart };

export type Messages = typeof en;
