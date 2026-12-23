import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { Picture } from "./computer/computer-shots.ts";

/** Base64 as a data URL carries it, or starting as a PNG, JPEG, WebP or GIF file does, wherever in a text it sits. */
const PICTURE_IN_TEXT = /(data:image\/[\w.+-]+;base64,)[A-Za-z0-9+/]+={0,2}|(?:iVBORw0KGgo|\/9j\/|UklGR|R0lGOD)[A-Za-z0-9+/]{16,}={0,2}/g;

const isImageType = (mimeType: unknown) => typeof mimeType === "string" && mimeType.startsWith("image/");

const holdsPictureBytes = (holder: Record<string, unknown>, key: string, field: unknown) =>
  (key === "data" || key === "blob") &&
  typeof field === "string" &&
  field !== "" &&
  (holder.type === "image" || isImageType(holder.mimeType) || isImageType(holder.media_type));

/** The value with the picture data emptied wherever it is held, at any depth; the very same value when it holds none. */
function emptiedOfPictures<T>(value: T): T {
  if (typeof value === "string") return value.replace(PICTURE_IN_TEXT, "$1") as T;
  if (Array.isArray(value)) {
    const items = value.map(emptiedOfPictures);
    return (items.every((item, index) => item === value[index]) ? value : items) as T;
  }
  if (value === null || typeof value !== "object") return value;
  const holder = value as Record<string, unknown>;
  const fields = Object.entries(holder).map(([key, field]) => [key, holdsPictureBytes(holder, key, field) ? "" : emptiedOfPictures(field)] as const);
  return (fields.every(([key, field]) => field === holder[key]) ? value : Object.fromEntries(fields)) as T;
}

export const holdsPictures = (update: acp.ToolCallUpdate) => emptiedOfPictures(update) !== update;

function linkedPicture(item: acp.ToolCallContent, linkTo: (picture: Picture) => string): acp.ToolCallContent {
  if (item.type !== "content" || item.content.type !== "image" || !item.content.data) return item;
  const { data, mimeType } = item.content;
  return { ...item, content: { type: "image", mimeType, data: "", uri: linkTo({ data, mimeType }) } };
}

/** The update without any picture data: the pictures its content shows become links, every other copy is emptied. */
export function withPicturesLinked<T extends acp.ToolCallUpdate>(update: T, linkTo: (picture: Picture) => string): T {
  const content = update.content?.map((item) => linkedPicture(item, linkTo));
  return emptiedOfPictures(content ? { ...update, content } : update);
}
