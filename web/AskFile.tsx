import type { SyntheticEvent } from "react";
import { askFileTypeOf } from "../shared/ask-files.ts";

/** Two takes at once can't be told apart, so starting one stops the others of the question. */
function stopTheOthers({ currentTarget }: SyntheticEvent<HTMLMediaElement>) {
  currentTarget
    .closest(".ask-options")
    ?.querySelectorAll<HTMLMediaElement>("audio, video")
    .forEach((other) => other !== currentTarget && other.pause());
}

/** The sound, video or picture an option of a question is about, to play or see where it is chosen. */
export function AskFile({ file, label, url }: { file: string; label: string; url: string }) {
  switch (askFileTypeOf(file)?.kind) {
    case "audio":
      return <audio className="ask-file" controls preload="metadata" src={url} aria-label={label} onPlay={stopTheOthers} />;
    case "video":
      return <video className="ask-file" controls playsInline preload="metadata" src={url} aria-label={label} onPlay={stopTheOthers} />;
    case "image":
      return <img className="ask-file" src={url} alt={label} />;
    case undefined:
      return null;
  }
}
