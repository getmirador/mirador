import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import type { HarnessId, StoredEvent } from "../shared/model.ts";
import { panelSlashCommands } from "../shared/panel-commands.ts";
import { clearSlashCommand, latestSlashCommands, matchingCommands, reloadSlashCommand, runsOnEnter, slashQuery, type SlashCommand } from "../shared/slash-commands.ts";
import {
  IMAGE_COMMAND,
  isMediaGenConfigured,
  MASK_COMMAND,
  mediaImageGenerateAvailable,
  mediaImageMaskAvailable,
  mediaImageUpscaleAvailable,
  mediaMusicAvailable,
  mediaShapeAvailable,
  mediaSpeechAvailable,
  mediaVideoGenerateAvailable,
  mediaVideoUpscaleAvailable,
  SHAPE_COMMAND,
  SOUND_COMMAND,
  SPEECH_COMMAND,
  UPSCALE_COMMAND,
  VIDEO_COMMAND,
  type MediaGenSettings,
  type MediaModelsSnapshot,
} from "../shared/media-gen.ts";
import { connection } from "./connection.ts";
import { loginSlashCommand } from "./login-request.ts";
import { laterSlashCommand, remindSlashCommand } from "./reminders.ts";
import { sideChatSlashCommand } from "./side-chats.ts";
import { pluginCommands, usePluginCommandsListed } from "./plugin-commands.tsx";
import { SuggestionList, suggestionAttributes, suggestionKey, usePickedSuggestion } from "./SuggestionList.tsx";
import { t } from "./i18n/index.ts";
import { randomId } from "../shared/random-id.ts";

const LIST_ID = "slash-commands";

interface AgentOfConversation {
  conversationId: string;
  harness: HarnessId;
  profileId: string | null;
}

/**
 * The commands the agent last listed in this conversation's events; until it has (its session starts with the first
 * message), the host's best guess from other conversations with the same agent, asked again when the conversation
 * moves to another agent or profile. Looked up only once wanted.
 */
function useSlashCommands({ conversationId, harness, profileId }: AgentOfConversation, events: StoredEvent[], wanted: boolean) {
  const listed = useMemo(() => (wanted ? latestSlashCommands(events) : null), [wanted, events]);
  const guessKey = JSON.stringify([conversationId, harness, profileId]);
  const [guessed, setGuessed] = useState<{ key: string; commands: SlashCommand[] } | null>(null);
  const hasGuess = guessed?.key === guessKey;

  useEffect(() => {
    if (!wanted || listed || hasGuess) return;
    const requestId = randomId();
    const unsubscribe = connection.onMessage((message) => {
      if (message.type === "slash-commands.listed" && message.requestId === requestId) setGuessed({ key: guessKey, commands: message.commands });
    });
    connection.send({ type: "slash-commands.list", requestId, conversationId });
    return unsubscribe;
  }, [wanted, listed, hasGuess, guessKey, conversationId]);

  return listed ?? (hasGuess ? guessed.commands : []);
}

export const imageSlashCommand: SlashCommand = {
  name: IMAGE_COMMAND,
  description: "Generate or edit an image on the canvas",
  hint: "prompt",
};

export const upscaleSlashCommand: SlashCommand = {
  name: UPSCALE_COMMAND,
  description: "Upscale an attached image, or run with no arguments to upscale in Media Studio",
  hint: "[scale=2] [creativity=0]",
};

export const maskSlashCommand: SlashCommand = {
  name: MASK_COMMAND,
  description: "Cut out a subject or create a mask from an attached image",
  hint: "[bg=transparent|auto]",
};

export const videoSlashCommand: SlashCommand = {
  name: VIDEO_COMMAND,
  description: "Generate a video on the canvas",
  hint: "prompt",
};

export const soundSlashCommand: SlashCommand = {
  name: SOUND_COMMAND,
  description: "Make a song on the canvas",
  hint: "description, then lyrics",
};

export const speechSlashCommand: SlashCommand = {
  name: SPEECH_COMMAND,
  description: "Synthesize speech on the canvas",
  hint: "[voice=...] [lang=...] text",
};

export const shapeSlashCommand: SlashCommand = {
  name: SHAPE_COMMAND,
  description: "Turn an attached image into a 3D shape",
  hint: "[format=glb] [resolution=256] [steps=30] [volume=dense] [cutout=true]",
};

const MEDIA_COMMAND_NAMES = new Set([IMAGE_COMMAND, UPSCALE_COMMAND, MASK_COMMAND, VIDEO_COMMAND, SOUND_COMMAND, SPEECH_COMMAND, SHAPE_COMMAND]);

const inPageLanguage = (command: SlashCommand) => ({ ...command, description: t.chat.slashCommandDescriptions[command.name] ?? command.description });

const miradorCommands = [clearSlashCommand, reloadSlashCommand, loginSlashCommand, laterSlashCommand, remindSlashCommand, sideChatSlashCommand].map(inPageLanguage);

const mediaSlashCommandsFor = (settings?: MediaGenSettings, models?: MediaModelsSnapshot | null): SlashCommand[] => {
  if (!settings || !isMediaGenConfigured(settings)) return [];
  const list: SlashCommand[] = [];
  if (mediaImageGenerateAvailable(settings, models)) list.push(inPageLanguage(imageSlashCommand));
  const canUpscaleImage = mediaImageUpscaleAvailable(settings, models);
  const canUpscaleVideo = mediaVideoUpscaleAvailable(settings, models);
  if (canUpscaleImage) {
    list.push(inPageLanguage(upscaleSlashCommand));
  } else if (canUpscaleVideo) {
    list.push({
      ...upscaleSlashCommand,
      description: t.chat.slashCommandDescriptions.upscaleVideoOnly ?? t.chat.slashCommandDescriptions.upscale ?? upscaleSlashCommand.description,
      hint: "",
    });
  }
  if (mediaImageMaskAvailable(settings, models)) list.push(inPageLanguage(maskSlashCommand));
  if (mediaVideoGenerateAvailable(settings, models)) list.push(inPageLanguage(videoSlashCommand));
  if (mediaSpeechAvailable(settings, models)) list.push(inPageLanguage(speechSlashCommand));
  if (mediaMusicAvailable(settings, models)) list.push(inPageLanguage(soundSlashCommand));
  if (mediaShapeAvailable(settings, models)) list.push(inPageLanguage(shapeSlashCommand));
  return list;
};

/** The commands Mirador runs itself, so they stand even where the agent does not list them; the plugins' but those the profile turned off. */
const miradorCommandsFor = (harness: HarnessId, pluginsOff: string[], mediaGenSettings?: MediaGenSettings, mediaModels?: MediaModelsSnapshot | null) => [
  ...miradorCommands,
  ...mediaSlashCommandsFor(mediaGenSettings, mediaModels),
  ...(harness === "claude" ? panelSlashCommands.map(inPageLanguage) : []),
  ...pluginCommands(pluginsOff),
];

const withMiradorCommands = (commands: SlashCommand[], own: SlashCommand[]) => [
  ...commands.filter(({ name }) => !own.some((same) => same.name === name)),
  ...own,
];

/**
 * Suggests the agent's slash commands while the message is a / and the start of a name, as Claude Code does: ↑/↓
 * pick, Tab writes the command out, Enter writes it out to type its arguments after (or runs one typed in full), Esc
 * puts it away.
 */
export function useSlashCommandMenu({
  conversationId,
  harness,
  profileId,
  pluginsOff,
  mediaGenSettings,
  mediaModels,
  events,
  text,
  setText,
  run,
}: AgentOfConversation & {
  pluginsOff: string[];
  mediaGenSettings?: MediaGenSettings;
  mediaModels?: MediaModelsSnapshot | null;
  events: StoredEvent[];
  text: string;
  setText: (text: string) => void;
  run: (message: string, event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  const query = slashQuery(text);
  const commands = useSlashCommands({ conversationId, harness, profileId }, events, query !== null);
  const ofPlugins = usePluginCommandsListed();
  const matches = useMemo(
    () => (query === null ? [] : matchingCommands(withMiradorCommands(commands, miradorCommandsFor(harness, pluginsOff, mediaGenSettings, mediaModels)), query)),
    [commands, ofPlugins, harness, pluginsOff, mediaGenSettings, mediaModels, query],
  );
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  const { pickedIndex, move } = usePickedSuggestion(matches.length, query);
  const open = matches.length > 0 && dismissedAt !== text;

  const writeOut = (command: SlashCommand) => setText(`/${command.name} `);

  /** Handles the key if the menu is open and the key is one of its own; returns whether it did. */
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const key = open ? suggestionKey(event) : null;
    if (!key) return false;
    const command = matches[pickedIndex]!;
    if (key === "next") move(1);
    else if (key === "previous") move(-1);
    else if (key === "complete") writeOut(command);
    else if (key === "choose") {
      const bareMediaCommand = MEDIA_COMMAND_NAMES.has(command.name) && text === `/${command.name}`;
      if (runsOnEnter(command, text) || bareMediaCommand) run(`/${command.name}`, event);
      else writeOut(command);
    } else setDismissedAt(text);
    event.preventDefault();
    return true;
  };

  const menu = open ? (
    <SuggestionList id={LIST_ID} label={t.chat.menus.slashCommands} className="slash-commands" items={matches} keyOf={({ name }) => name} pickedIndex={pickedIndex} onPick={writeOut}>
      {(command) => (
        <>
          <span className="slash-command-name">/{command.name}</span>
          <span className="slash-command-description" title={command.description}>
            {command.description}
          </span>
          {command.hint && <span className="slash-command-hint">{command.hint}</span>}
        </>
      )}
    </SuggestionList>
  ) : null;
  return { onKeyDown, textareaAttributes: suggestionAttributes(LIST_ID, open, pickedIndex), menu };
}
