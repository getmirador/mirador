import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { flatSelectOptions, offersValue } from "../../shared/config-options.ts";
import type { StarterHarness } from "../../shared/guided-start.ts";
import { harnessLabels, type Profile } from "../../shared/model.ts";
import type { ProfileDraft } from "../../shared/protocol.ts";

/** opencode's one free model whose provider says it keeps nothing and learns from nothing sent to it. */
export const FREE_MODEL = "opencode/deepseek-v4.1-flash-free";

const [FREE_MODEL_PROVIDER, FREE_MODEL_NAME] = FREE_MODEL.split("/") as [string, string];

/**
 * opencode names conversations with `small_model`, which would otherwise send their text to another free model. Left to
 * think, even at its lowest effort, the model can spend minutes and all of its output on that, before it writes anything.
 */
const FREE_MODEL_SETTINGS = {
  model: FREE_MODEL,
  small_model: FREE_MODEL,
  provider: { [FREE_MODEL_PROVIDER]: { models: { [FREE_MODEL_NAME]: { options: { reasoningEffort: "none" } } } } },
};

const PINNED_MODEL = `OPENCODE_CONFIG_CONTENT='${JSON.stringify(FREE_MODEL_SETTINGS)}'`;

export const FREE_PROFILE_NAME = "opencode (free)";

export const starterProfileDraft = (harness: StarterHarness): ProfileDraft => ({
  name: harnessLabels[harness],
  harness,
  environment: "",
  prelaunch: "",
  model: null,
  mode: null,
  effort: null,
  bypassPermissions: false,
  askMode: "wait",
  color: null,
  pluginsOff: [],
});

export const freeProfileDraft = (): ProfileDraft => ({
  ...starterProfileDraft("opencode"),
  name: FREE_PROFILE_NAME,
  freeModel: true,
  environment: PINNED_MODEL,
  model: FREE_MODEL,
});

type FreeProfileMarks = Pick<Profile, "harness" | "freeModel" | "environment">;

export const isFreeProfile = ({ harness, freeModel, environment }: FreeProfileMarks) =>
  harness === "opencode" && freeModel === true && environment.split(/\r?\n/).includes(PINNED_MODEL);

const modelOption = (configOptions: SessionConfigOption[]) => configOptions.find(({ category }) => category === "model");

const offersFreeModel = (configOptions: SessionConfigOption[]) => {
  const models = modelOption(configOptions);
  return models !== undefined && offersValue(models, FREE_MODEL);
};

export const startsOnFreeModel = (configOptions: SessionConfigOption[]) =>
  offersFreeModel(configOptions) && modelOption(configOptions)!.currentValue === FREE_MODEL;

/**
 * Where a profile's model is missing, Mirador goes on with the agent's own default, which for opencode is a model that
 * may keep what it is sent. The free profile must rather not send anything.
 */
export const isOffFreeModel = (profile: FreeProfileMarks, configOptions: SessionConfigOption[]) => isFreeProfile(profile) && !startsOnFreeModel(configOptions);

/** opencode 2 has no setting for the only model to offer, so the free profile's choice is narrowed here. */
export const withFreeModelAlone = (profile: FreeProfileMarks | undefined, configOptions: SessionConfigOption[]) =>
  profile && isFreeProfile(profile) && offersFreeModel(configOptions)
    ? configOptions.map((option) =>
        option.category === "model" && option.type === "select" ? { ...option, options: flatSelectOptions(option).filter(({ value }) => value === FREE_MODEL) } : option,
      )
    : configOptions;
