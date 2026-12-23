import { computerShotPath } from "../../shared/computer.ts";

const MOST_SHOTS_OF_A_CONVERSATION = 60;

export interface Picture {
  data: string;
  mimeType: string;
}

/** The screenshots of the computer tools, held in memory only, so that none ever reaches the disk. */
export class ComputerShots {
  private readonly shots = new Map<string, Map<string, Picture>>();

  /** The path the picture is served at until it is forgotten; a picture already kept keeps its path. */
  keep(conversationId: string, { data, mimeType }: Picture): string {
    const kept = this.shots.get(conversationId) ?? new Map<string, Picture>();
    this.shots.set(conversationId, kept);
    const same = [...kept].find(([, picture]) => picture.data === data && picture.mimeType === mimeType);
    if (same) return computerShotPath(conversationId, same[0]);
    const id = crypto.randomUUID();
    kept.set(id, { data, mimeType });
    if (kept.size > MOST_SHOTS_OF_A_CONVERSATION) kept.delete(kept.keys().next().value!);
    return computerShotPath(conversationId, id);
  }

  read(conversationId: string, id: string): { bytes: Buffer<ArrayBuffer>; mimeType: string } | undefined {
    const picture = this.shots.get(conversationId)?.get(id);
    return picture && { bytes: Buffer.from(picture.data, "base64"), mimeType: picture.mimeType };
  }

  forget(conversationId: string) {
    this.shots.delete(conversationId);
  }
}
