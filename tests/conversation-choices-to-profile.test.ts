import { expect, test } from "bun:test";
import { conversationSettingValue, withConversationChoices, type PluginProfileSetting } from "../shared/apps.ts";

const roleSettings: PluginProfileSetting[] = [
  {
    id: "delegation",
    label: "Delegation",
    choices: [
      { value: "when-it-helps", label: "Agent decides" },
      { value: "lead", label: "Fixed rules" },
    ],
    default: "when-it-helps",
  },
  { id: "scout-profile", legacyId: "delegate-to", group: "scout", label: "Profile", choices: "all-profiles", default: "" },
  { id: "scout-model", legacyId: "delegate-model", group: "scout", label: "Model", choices: { modelsOf: "scout-profile" }, default: "" },
  { id: "scout-effort", group: "scout", label: "Effort", choices: { effortsOf: "scout-profile", modelOf: "scout-model" }, default: "" },
  {
    id: "scout-lead",
    group: "scout",
    label: "Takes",
    shownWhen: { setting: "delegation", is: "lead" },
    choices: [
      { value: "beyond-3-files", label: "Searches beyond 3 files" },
      { value: "broad-only", label: "Only broad searches" },
    ],
    default: "beyond-3-files",
  },
  { id: "api-key", kind: "secret", label: "API key" },
];

const withRoles = (roles: Record<string, string>) => ({ pluginSettings: { roles } });
const effectiveValues = (conversation: ReturnType<typeof withRoles> | undefined, profile: ReturnType<typeof withRoles>) =>
  roleSettings.map((setting) => conversationSettingValue(conversation, profile, "roles", setting, roleSettings));

test("a conversation's own choice becomes its profile's, beside what the profile already had", () => {
  const profile = { name: "Main", pluginSettings: { roles: { "scout-profile": "Fast", "scout-effort": "high", "api-key": "kept" }, other: { mode: "on" } } };
  const saved = withConversationChoices(profile, withRoles({ "scout-effort": "low" }), "roles", roleSettings);
  expect(saved).toEqual({ name: "Main", pluginSettings: { roles: { "scout-profile": "Fast", "scout-effort": "low", "api-key": "kept" }, other: { mode: "on" } } });
});

test("a profile chosen in the conversation brings the model and effort it has there, not the profile's old ones", () => {
  const profile = withRoles({ "scout-profile": "Fast", "scout-model": "haiku", "scout-effort": "high" });
  const conversation = withRoles({ "scout-profile": "Deep", "scout-effort": "max" });
  const saved = withConversationChoices(profile, conversation, "roles", roleSettings);
  expect(saved.pluginSettings.roles).toEqual({ "scout-profile": "Deep", "scout-model": "", "scout-effort": "max" });
  expect(effectiveValues(undefined, saved), "following the saved profile gives what the conversation had").toEqual(effectiveValues(conversation, profile));
});

test("saving drops the legacy key a setting replaced, on either side, so the old value can't come back", () => {
  const profile = withRoles({ "delegate-to": "Fast", "delegate-model": "haiku" });
  const conversation = withRoles({ "delegate-to": "Deep" });
  const saved = withConversationChoices(profile, conversation, "roles", roleSettings);
  expect(saved.pluginSettings.roles).toEqual({ "scout-profile": "Deep", "scout-model": "", "scout-effort": "" });
  expect(effectiveValues(undefined, saved)).toEqual(effectiveValues(conversation, profile));
});

test("a role turned off in the conversation, an empty choice, is saved as off", () => {
  const saved = withConversationChoices(withRoles({ "scout-profile": "Fast", "scout-model": "haiku", "scout-effort": "high" }), withRoles({ "scout-profile": "" }), "roles", roleSettings);
  expect(saved.pluginSettings.roles).toEqual({ "scout-profile": "", "scout-model": "", "scout-effort": "" });
});

test("a choice the panel doesn't show now is saved too, so following the profile loses nothing", () => {
  const saved = withConversationChoices(withRoles({}), withRoles({ "scout-lead": "broad-only" }), "roles", roleSettings);
  expect(saved.pluginSettings.roles).toEqual({ "scout-lead": "broad-only" });
});

test("a conversation without choices of its own leaves the profile as it was, without pinning today's defaults", () => {
  const profile = { pluginSettings: { roles: { delegation: "lead" } } };
  expect(withConversationChoices(profile, { pluginSettings: { other: { mode: "on" } } }, "roles", roleSettings)).toBe(profile);
  const bare: { name: string; pluginSettings?: Record<string, Record<string, string>> } = { name: "Bare" };
  expect(withConversationChoices(bare, withRoles({ delegation: "lead" }), "roles", roleSettings)).toEqual({ name: "Bare", pluginSettings: { roles: { delegation: "lead" } } });
});
