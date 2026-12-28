import { expect, test } from "bun:test";
import type { ConversationService } from "../host/conversations.ts";
import { Hub, socketData, type BrowserSocket } from "../host/hub.ts";
import { ProfileService } from "../host/profiles.ts";
import { Store } from "../host/store.ts";
import type { UsageLimitFallback } from "../shared/model.ts";
import type { ProfileDraft, ServerMessage } from "../shared/protocol.ts";

const draft = (name: string, usageLimitFallback?: UsageLimitFallback): ProfileDraft => ({
  name,
  harness: "claude",
  environment: "",
  prelaunch: "",
  model: null,
  mode: null,
  effort: null,
  bypassPermissions: false,
  askMode: "wait",
  color: null,
  pluginsOff: [],
  ...(usageLimitFallback && { usageLimitFallback }),
});

function aProfileService() {
  const store = new Store(":memory:");
  const hub = new Hub();
  const told: ServerMessage[] = [];
  hub.add({ data: socketData("page", { deviceId: null, personId: "owner", isOwner: true }), send: (payload: string) => told.push(JSON.parse(payload)) } as unknown as BrowserSocket);
  const profiles = new ProfileService(store, hub, { restartProfile: () => {} } as unknown as ConversationService, () => ({}), () => undefined);
  return { store, profiles, told };
}

test("the profile to go on with at a usage limit is saved with whether to ask first, and reads back until it is taken away", () => {
  const { store, profiles } = aProfileService();
  const spare = profiles.save(draft("spare"));
  const { id } = profiles.save(draft("work"));
  expect(store.findProfile(id)).not.toHaveProperty("usageLimitFallback");

  for (const withoutAsking of [true, false]) {
    profiles.save({ ...draft("work", { profileId: spare.id, withoutAsking }), id });
    expect(store.findProfile(id)?.usageLimitFallback).toEqual({ profileId: spare.id, withoutAsking });
  }

  profiles.save({ ...draft("work"), id });
  expect(store.findProfile(id)).not.toHaveProperty("usageLimitFallback");
});

test("a profile goes on with neither itself nor a profile that isn't there", () => {
  const { store, profiles } = aProfileService();
  const { id } = profiles.save(draft("work"));

  for (const profileId of [id, "gone"]) {
    const saved = profiles.save({ ...draft("work", { profileId, withoutAsking: true }), id });
    expect(saved).not.toHaveProperty("usageLimitFallback");
    expect(store.findProfile(id)).not.toHaveProperty("usageLimitFallback");
  }
});

test("deleting the profile others go on with takes it from them, and tells the pages", () => {
  const { store, profiles, told } = aProfileService();
  const spare = profiles.save(draft("spare"));
  const work = profiles.save(draft("work", { profileId: spare.id, withoutAsking: true }));
  const other = profiles.save(draft("other", { profileId: work.id, withoutAsking: true }));
  told.length = 0;

  profiles.delete(spare.id);

  expect(store.findProfile(work.id)).not.toHaveProperty("usageLimitFallback");
  expect(store.findProfile(other.id)?.usageLimitFallback).toEqual({ profileId: work.id, withoutAsking: true });
  const upserted = told.flatMap((message) => (message.type === "profile.upserted" ? [message.profile] : []));
  expect(upserted.map(({ id }) => id)).toEqual([work.id]);
  expect(upserted[0]).not.toHaveProperty("usageLimitFallback");
});
