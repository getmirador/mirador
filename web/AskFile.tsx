import type { SyntheticEvent } from "react";
import { askFileTypeOf } from "../shared/ask-files.ts";
import { t } from "./i18n/index.ts";

/** Two takes at once can't be told apart, so starting one stops the others of the question. */
function stopTheOthers({ currentTarget }: SyntheticEvent<HTMLMediaElement>) {
  currentTarget
    .closest(".ask-options")
    ?.querySelectorAll<HTMLMediaElement>("audio, video")
    .forEach((other) => other !== currentTarget && other.pause());
}

/** The sound, video or picture an option of a question is about, to play or see where it is chosen; a picture opens larger. */
export function AskFile({ file, label, url, onEnlarge }: { file: string; label: string; url: string; onEnlarge: (src: string) => void }) {
  switch (askFileTypeOf(file)?.kind) {
    case "audio":
      return <audio className="ask-file" controls preload="metadata" src={url} aria-label={label} onPlay={stopTheOthers} />;
    case "video":
      return <video className="ask-file" controls playsInline preload="metadata" src={url} aria-label={label} onPlay={stopTheOthers} />;
    case "image":
      return (
        <button type="button" className="ask-file ask-picture" aria-label={t.canvas.ask.enlargePicture(label)} onClick={() => onEnlarge(url)}>
          <img src={url} alt="" />
        </button>
      );
    case undefined:
      return null;
  }
}
