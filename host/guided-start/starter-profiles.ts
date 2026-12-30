import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { flatSelectOptions, offersValue } from "../../shared/config-options.ts";
import { FREE_MODEL, isFreeProfile, PINNED_FREE_MODEL, type FreeProfileMarks, type StarterHarness } from "../../shared/guided-start.ts";
import { harnessLabels } from "../../shared/model.ts";
import type { ProfileDraft } from "../../shared/protocol.ts";

export { FREE_MODEL, isFreeProfile };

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
  environment: PINNED_FREE_MODEL,
  model: FREE_MODEL,
});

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
