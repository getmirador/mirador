export type AskFileKind = "audio" | "video" | "image";

export interface AskFileType {
  kind: AskFileKind;
  mimeType: string;
}

const TYPES: Record<string, AskFileType> = {
  mp3: { kind: "audio", mimeType: "audio/mpeg" },
  wav: { kind: "audio", mimeType: "audio/wav" },
  m4a: { kind: "audio", mimeType: "audio/mp4" },
  aac: { kind: "audio", mimeType: "audio/aac" },
  ogg: { kind: "audio", mimeType: "audio/ogg" },
  opus: { kind: "audio", mimeType: "audio/ogg" },
  flac: { kind: "audio", mimeType: "audio/flac" },
  mp4: { kind: "video", mimeType: "video/mp4" },
  m4v: { kind: "video", mimeType: "video/mp4" },
  mov: { kind: "video", mimeType: "video/quicktime" },
  webm: { kind: "video", mimeType: "video/webm" },
  png: { kind: "image", mimeType: "image/png" },
  jpg: { kind: "image", mimeType: "image/jpeg" },
  jpeg: { kind: "image", mimeType: "image/jpeg" },
  gif: { kind: "image", mimeType: "image/gif" },
  webp: { kind: "image", mimeType: "image/webp" },
};

export const ASK_FILE_EXTENSIONS = Object.keys(TYPES);

/** What a question's option does with a file, by its name; null for one the canvas neither plays nor shows. */
export function askFileTypeOf(file: string): AskFileType | null {
  const extension = /\.([A-Za-z0-9]+)$/.exec(file)?.[1]?.toLowerCase();
  return extension !== undefined && Object.hasOwn(TYPES, extension) ? TYPES[extension]! : null;
}

/** Where a signed-in page plays or shows the file of an option from: the option is named, never the file. */
export const askFileUrl = (conversationId: string, itemId: string, question: number, option: number) =>
  `/conversations/${conversationId}/ask-files/${itemId}/${question}/${option}`;
