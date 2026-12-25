import { useEffect, useRef, useState } from "react";
import {
  GEMINI_DEFAULT_BASE_URL,
  mediaGenSettingsProblem,
  modelsForImageGenerate,
  modelsForImageMask,
  modelsForImageUpscale,
  modelsForMusic,
  modelsForShape,
  modelsForSpeech,
  modelsForVideoGenerate,
  modelsForVideoUpscale,
  type DiscoveredMediaModel,
  type MediaGenSettings as Settings,
  type MediaModelsSnapshot,
  type MediaProviderEndpoint,
  type MediaProviderKind,
} from "../shared/media-gen.ts";
import { connection } from "./connection.ts";
import { t } from "./i18n/index.ts";
import { problemText } from "./problem-text.ts";
import { saveSetting } from "./saved-setting.ts";
import { SettingsSection, useSettingRow } from "./SettingsSection.tsx";

const words = t.media.settings;

type ProviderChoice = "off" | MediaProviderKind;

const emptyEndpoint = (provider: MediaProviderKind): MediaProviderEndpoint => ({
  provider,
  url: "",
  apiKey: "",
});

const capabilityLabels = (model: DiscoveredMediaModel): string[] => {
  const caps = model.capabilities;
  const pills: string[] = [];
  const isFilterOnlyImageModel = model.kinds.includes("image") && (Boolean(caps.imageUpscale) || Boolean(caps.imageMask)) && caps.imageGeneration !== true;
  const isUpscaleOnlyVideoModel = model.kinds.includes("video") && Boolean(caps.videoUpscale) && caps.videoGeneration !== true;
  if ((model.kinds.includes("image") && !isFilterOnlyImageModel) || caps.imageGeneration) pills.push(words.capabilities.image);
  if (caps.imageEdit) pills.push(words.capabilities.edit);
  if (caps.imageMask || caps.imageEditMask) pills.push(words.capabilities.mask);
  if (caps.imageTransparent) pills.push(words.capabilities.transparent);
  if (caps.imageRebalance && caps.imageRebalance.length > 0) pills.push(words.capabilities.rebalance);
  if ((model.kinds.includes("video") && !isUpscaleOnlyVideoModel) || caps.videoGeneration) pills.push(words.capabilities.video);
  if (caps.videoImageCond) pills.push(words.capabilities.i2v);
  if (caps.videoKeyframes) pills.push(words.capabilities.keyframes);
  if (caps.videoGuideAudio) pills.push(words.capabilities.audio);
  if (caps.imageUpscale || caps.videoUpscale) pills.push(words.capabilities.upscale);
  if (
    (caps.imageMaxRefImages ?? 0) > 1 ||
    (caps.videoMaxRefImages ?? 0) > 0 ||
    (caps.videoMaxRefVideos ?? 0) > 0 ||
    (caps.videoMaxRefAudios ?? 0) > 0
  ) {
    pills.push(words.capabilities.refs);
  }
  if (model.kinds.includes("audio") || caps.audioGeneration) pills.push(words.capabilities.sound);
  if (caps.audioKind === "speech") pills.push(words.capabilities.speech);
  if (caps.audioKind === "music") pills.push(words.capabilities.music);
  if (caps.audioVoiceLibrary) pills.push(words.capabilities.voiceLibrary);
  if ((caps.audioMaxReferences ?? 0) > 0) pills.push(words.capabilities.voiceCloning);
  if (caps.shapeGeneration) pills.push(words.capabilities.shape);
  return pills;
};

function ProviderEndpointFields({
  idPrefix,
  endpoint,
  onChange,
}: {
  idPrefix: string;
  endpoint: MediaProviderEndpoint;
  onChange: (next: MediaProviderEndpoint) => void;
}) {
  const [revealKey, setRevealKey] = useState(false);
  const row = useSettingRow();
  const isGemini = endpoint.provider === "gemini";

  return (
    <div className="media-settings-fields">
      {!isGemini && (
        <label className="media-settings-field" {...row(words.serverUrl, words.serverUrlHint)}>
          <span>{words.serverUrl}</span>
          <input
            id={`${idPrefix}-url`}
            type="url"
            value={endpoint.url}
            placeholder={words.serverUrlPlaceholder}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => onChange({ ...endpoint, url: event.target.value })}
          />
          <span className="hint">{words.serverUrlHint}</span>
        </label>
      )}
      <label className="media-settings-field" {...row(words.apiKey, isGemini ? words.apiKeyRequired : words.apiKeyOptional)}>
        <span>{words.apiKey}</span>
        <div className="media-settings-secret-row">
          <input
            id={`${idPrefix}-key`}
            type={revealKey ? "text" : "password"}
            value={endpoint.apiKey}
            placeholder={isGemini ? words.apiKeyPlaceholderRequired : words.apiKeyPlaceholderOptional}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onChange({ ...endpoint, apiKey: event.target.value })}
          />
          <button type="button" className="media-settings-reveal" onClick={() => setRevealKey((shown) => !shown)}>
            {revealKey ? words.hideKey : words.showKey}
          </button>
        </div>
        <span className="hint">{isGemini ? words.apiKeyRequired : words.apiKeyOptional}</span>
      </label>
      {isGemini && (
        <label className="media-settings-field" {...row(words.baseUrlOverride, GEMINI_DEFAULT_BASE_URL)}>
          <span>{words.baseUrlOverride}</span>
          <input
            id={`${idPrefix}-base-url`}
            type="url"
            value={endpoint.url}
            placeholder={words.baseUrlPlaceholder}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => onChange({ ...endpoint, url: event.target.value })}
          />
        </label>
      )}
    </div>
  );
}

function DefaultModelField({
  label,
  value,
  discovered,
  onChange,
}: {
  label: string;
  value: string;
  discovered: DiscoveredMediaModel[];
  onChange: (value: string) => void;
}) {
  const row = useSettingRow();
  const known = discovered.some((model) => model.id === value);
  const [typedValue, setTypedValue] = useState<string | null>(null);
  const customMode = value === typedValue || (value !== "" && !known);
  const discoveredIds = discovered.map(({ id }) => id).join("\n");

  useEffect(() => {
    if (known) setTypedValue(null);
  }, [discoveredIds]);

  const selectValue = customMode ? "__custom__" : value;

  return (
    <div className="media-settings-field" {...row(label, words.defaultsHint)}>
      <label className="media-settings-field-inner">
        <span>{label}</span>
        <select
          value={selectValue}
          onChange={(event) => {
            const next = event.target.value;
            if (next === "__custom__") {
              setTypedValue(known ? "" : value);
              if (known) onChange("");
            } else {
              setTypedValue(null);
              onChange(next);
            }
          }}
        >
          <option value="">{words.autoFirst}</option>
          {discovered.map((model) => (
            <option key={`${model.source}:${model.id}`} value={model.id}>
              {model.label && model.label !== model.id ? `${model.label} (${model.id})` : model.id}
            </option>
          ))}
          <option value="__custom__">{words.customModel}</option>
        </select>
      </label>
      {customMode && (
        <input
          type="text"
          value={value}
          placeholder={words.customModelPlaceholder}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => {
            setTypedValue(event.target.value);
            onChange(event.target.value);
          }}
        />
      )}
    </div>
  );
}

/**
 * Host-stored settings for built-in image and video generation (OpenAI-compatible / Radiance / Gemini).
 * Supports a separate video server so providers can be mixed and matched.
 */
export function MediaGenSettings({
  settings,
  models,
}: {
  settings: Settings;
  models: MediaModelsSnapshot | null;
}) {
  const row = useSettingRow();
  const savedJson = JSON.stringify(settings);
  const [draft, setDraft] = useState<Settings>(settings);
  const [discovered, setDiscovered] = useState<MediaModelsSnapshot | null>(models);
  const [saving, setSaving] = useState(false);
  const [saveOutcome, setSaveOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);

  const serverDrafts = useRef(new Map<MediaProviderKind, MediaProviderEndpoint>());
  const videoDrafts = useRef(new Map<MediaProviderKind, MediaProviderEndpoint>());
  const [separateVideoEnabled, setSeparateVideoEnabled] = useState(settings.videoServer !== null);
  const [lastVideoProvider, setLastVideoProvider] = useState<MediaProviderKind>(settings.videoServer?.provider ?? "gemini");

  const dirty = JSON.stringify(draft) !== savedJson;
  const draftStartedFrom = useRef(savedJson);

  useEffect(() => {
    const untouched = JSON.stringify(draft) === draftStartedFrom.current;
    draftStartedFrom.current = savedJson;
    if (!untouched) return;
    setDraft(JSON.parse(savedJson) as Settings);
    setSeparateVideoEnabled(settings.videoServer !== null);
    if (settings.videoServer) setLastVideoProvider(settings.videoServer.provider);
  }, [savedJson]);

  useEffect(() => {
    if (models !== null) setDiscovered(models);
  }, [models]);

  const primaryChoice: ProviderChoice = draft.server?.provider ?? "off";
  const videoChoice: MediaProviderKind = draft.videoServer?.provider ?? lastVideoProvider;

  const choosePrimary = (choice: ProviderChoice) => {
    setSaveOutcome(null);
    if (draft.server) serverDrafts.current.set(draft.server.provider, draft.server);
    if (choice === "off") {
      setDraft((current) => ({ ...current, server: null }));
      return;
    }
    const remembered = serverDrafts.current.get(choice) ?? emptyEndpoint(choice);
    setDraft((current) => ({ ...current, server: remembered }));
  };

  const toggleSeparateVideo = (enabled: boolean) => {
    setSaveOutcome(null);
    setSeparateVideoEnabled(enabled);
    if (!enabled) {
      if (draft.videoServer) videoDrafts.current.set(draft.videoServer.provider, draft.videoServer);
      setDraft((current) => ({ ...current, videoServer: null }));
      return;
    }
    const remembered = videoDrafts.current.get(lastVideoProvider) ?? emptyEndpoint(lastVideoProvider);
    setDraft((current) => ({ ...current, videoServer: remembered }));
  };

  const chooseVideoProvider = (provider: MediaProviderKind) => {
    setSaveOutcome(null);
    if (draft.videoServer) videoDrafts.current.set(draft.videoServer.provider, draft.videoServer);
    setLastVideoProvider(provider);
    const remembered = videoDrafts.current.get(provider) ?? emptyEndpoint(provider);
    setDraft((current) => ({ ...current, videoServer: remembered }));
  };

  const save = async () => {
    const problem = mediaGenSettingsProblem(draft);
    if (problem) {
      setSaveOutcome({ ok: false, text: problemText(problem, t.problems) });
      return;
    }
    setSaving(true);
    setSaveOutcome(null);
    const failure = await saveSetting((requestId) => ({
      type: "media.settings.save",
      requestId,
      settings: draft,
    }));
    setSaving(false);
    if (failure) {
      setSaveOutcome({ ok: false, text: failure });
    } else {
      setSaveOutcome({ ok: true, text: words.saved });
    }
  };

  const reset = () => {
    const fresh = JSON.parse(savedJson) as Settings;
    setDraft(fresh);
    setSeparateVideoEnabled(fresh.videoServer !== null);
    if (fresh.videoServer) setLastVideoProvider(fresh.videoServer.provider);
    setSaveOutcome(null);
    setDiscoverError(null);
  };

  const discover = async () => {
    const problem = mediaGenSettingsProblem(draft);
    if (problem) {
      setDiscoverError(problemText(problem, t.problems));
      return;
    }
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const snapshot = await connection.sendAndAwait<MediaModelsSnapshot>(
        (requestId) => ({ type: "media.models.discover", requestId, settings: draft }),
        (message, requestId) => {
          if (message.type === "media.models" && message.requestId === requestId) return message.models;
          if (message.type === "error" && message.requestId === requestId && message.problem) {
            throw new Error(problemText(message.problem, t.problems));
          }
          return undefined;
        },
      );
      setDiscovered(snapshot);
      if (snapshot.error) setDiscoverError(snapshot.error);
    } catch (error) {
      setDiscoverError(error instanceof Error ? error.message : String(error));
    } finally {
      setDiscovering(false);
    }
  };

  const allModels = discovered?.models ?? [];
  const imageModels = modelsForImageGenerate(draft, discovered);
  const imageUpscaleModels = modelsForImageUpscale(draft, discovered);
  const imageMaskModels = modelsForImageMask(draft, discovered);
  const videoModels = modelsForVideoGenerate(draft, discovered);
  const videoUpscaleModels = modelsForVideoUpscale(draft, discovered);
  const speechModels = modelsForSpeech(draft, discovered);
  const musicModels = modelsForMusic(draft, discovered);
  const shapeModels = modelsForShape(draft, discovered);
  const soundPickerModels = musicModels;
  const hasServerDraft = draft.server !== null || draft.videoServer !== null;

  return (
    <SettingsSection title={t.labels.settingsPage.media} scope="host" hint={words.intro}>
      <fieldset
        className="voice-service media-settings-card"
        {...row(words.primaryServer, words.offNote, words.serverUrl, words.apiKey, words.providers.openai, words.providers.gemini)}
      >
        <legend>{words.primaryServer}</legend>
        <div className="media-segmented" role="radiogroup" aria-label={words.provider}>
          {(["off", "openai", "gemini"] as const).map((choice) => (
            <button
              key={choice}
              type="button"
              role="radio"
              aria-checked={primaryChoice === choice}
              className={primaryChoice === choice ? "active" : undefined}
              onClick={() => choosePrimary(choice)}
            >
              <span>{words.providers[choice]}</span>
              {choice !== "off" && <small>{words.providerDetail[choice]}</small>}
            </button>
          ))}
        </div>
        {draft.server === null ? (
          <p className="hint media-settings-off-note">{words.offNote}</p>
        ) : (
          <ProviderEndpointFields
            idPrefix="media-primary"
            endpoint={draft.server}
            onChange={(next) => {
              setSaveOutcome(null);
              serverDrafts.current.set(next.provider, next);
              setDraft((current) => ({ ...current, server: next }));
            }}
          />
        )}
      </fieldset>

      <fieldset
        className="voice-service media-settings-card"
        {...row(words.videoServer, words.separateVideoHint, words.useSeparateVideo)}
      >
        <legend>{words.videoServer}</legend>
        <label className="media-settings-checkbox">
          <input type="checkbox" checked={separateVideoEnabled} onChange={(event) => toggleSeparateVideo(event.target.checked)} />
          <span>{words.useSeparateVideo}</span>
        </label>
        <p className="hint">{words.separateVideoHint}</p>
        {separateVideoEnabled && draft.videoServer && (
          <>
            <div className="media-segmented compact" role="radiogroup" aria-label={`${words.videoServer} ${words.provider}`}>
              {(["openai", "gemini"] as const).map((choice) => (
                <button
                  key={choice}
                  type="button"
                  role="radio"
                  aria-checked={videoChoice === choice}
                  className={videoChoice === choice ? "active" : undefined}
                  onClick={() => chooseVideoProvider(choice)}
                >
                  <span>{words.providers[choice]}</span>
                  <small>{words.providerDetail[choice]}</small>
                </button>
              ))}
            </div>
            <ProviderEndpointFields
              idPrefix="media-video"
              endpoint={draft.videoServer}
              onChange={(next) => {
                setSaveOutcome(null);
                videoDrafts.current.set(next.provider, next);
                setDraft((current) => ({ ...current, videoServer: next }));
              }}
            />
          </>
        )}
      </fieldset>

      <fieldset
        className="voice-service media-settings-card"
        {...row(words.discoverSection, words.discoverHint, words.discover)}
      >
        <legend>{words.discoverSection}</legend>
        <div className="media-settings-discover-row">
          <button type="button" disabled={discovering || !hasServerDraft} onClick={() => void discover()}>
            {discovering ? words.discovering : words.discover}
          </button>
          <span className="hint">{words.discoverHint}</span>
        </div>

        {discoverError && (
          <p className="media-canvas-notice error" role="alert">
            {discoverError}
          </p>
        )}
        {discovered?.videoError && (
          <p className="media-canvas-notice error" role="alert">
            {words.videoErrorPrefix} {discovered.videoError}
          </p>
        )}

        {discovered === null && !discoverError && <p className="hint">{words.noModelsYet}</p>}
        {discovered !== null && allModels.length === 0 && !discoverError && <p className="hint">{words.noModelsFound}</p>}

        {allModels.length > 0 && (
          <ul className="media-settings-models">
            {allModels.map((model) => (
              <li key={`${model.source}:${model.provider}:${model.id}`} className="media-settings-model-row">
                <div className="media-settings-model-name">
                  <span className="media-settings-model-id">{model.label || model.id}</span>
                  {model.label && model.label !== model.id && <code className="media-settings-model-raw">{model.id}</code>}
                </div>
                <div className="media-settings-pills">
                  <span className={`media-pill provider-${model.provider}`}>{words.providerTag[model.provider]}</span>
                  {model.source === "video" && <span className="media-pill source">{words.sourceVideo}</span>}
                  {capabilityLabels(model).map((cap) => (
                    <span key={cap} className="media-pill">
                      {cap}
                    </span>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        )}

        {imageModels.length > 0 && videoModels.length === 0 && (
          <p className="media-settings-hint-box">{words.imageOnlyHint}</p>
        )}
      </fieldset>

      <fieldset
        className="voice-service media-settings-card"
        {...row(
          words.defaultsSection,
          words.defaultsHint,
          words.defaultImageModel,
          words.defaultImageUpscaleModel,
          words.defaultMaskModel,
          words.defaultVideoModel,
          words.defaultVideoUpscaleModel,
          words.defaultAudioModel,
          words.defaultSpeechModel,
          words.defaultShapeModel,
        )}
      >
        <legend>{words.defaultsSection}</legend>
        <p className="hint">{words.defaultsHint}</p>
        <div className="media-settings-defaults-grid">
          <DefaultModelField
            label={words.defaultImageModel}
            value={draft.defaultImageModel}
            discovered={imageModels}
            onChange={(defaultImageModel) => {
              setSaveOutcome(null);
              setDraft((current) => ({ ...current, defaultImageModel }));
            }}
          />
          {draft.server?.provider === "openai" && (
            <DefaultModelField
              label={words.defaultImageUpscaleModel}
              value={draft.defaultImageUpscaleModel}
              discovered={imageUpscaleModels}
              onChange={(defaultImageUpscaleModel) => {
                setSaveOutcome(null);
                setDraft((current) => ({ ...current, defaultImageUpscaleModel }));
              }}
            />
          )}
          {draft.server?.provider === "openai" && (
            <DefaultModelField
              label={words.defaultMaskModel}
              value={draft.defaultMaskModel}
              discovered={imageMaskModels}
              onChange={(defaultMaskModel) => {
                setSaveOutcome(null);
                setDraft((current) => ({ ...current, defaultMaskModel }));
              }}
            />
          )}
          <DefaultModelField
            label={words.defaultVideoModel}
            value={draft.defaultVideoModel}
            discovered={videoModels}
            onChange={(defaultVideoModel) => {
              setSaveOutcome(null);
              setDraft((current) => ({ ...current, defaultVideoModel }));
            }}
          />
          {(draft.server?.provider === "openai" || draft.videoServer?.provider === "openai") && (
            <DefaultModelField
              label={words.defaultVideoUpscaleModel}
              value={draft.defaultVideoUpscaleModel}
              discovered={videoUpscaleModels}
              onChange={(defaultVideoUpscaleModel) => {
                setSaveOutcome(null);
                setDraft((current) => ({ ...current, defaultVideoUpscaleModel }));
              }}
            />
          )}
          {draft.server?.provider === "openai" ? (
            <>
              <DefaultModelField
                label={words.defaultAudioModel}
                value={draft.defaultAudioModel}
                discovered={soundPickerModels}
                onChange={(defaultAudioModel) => {
                  setSaveOutcome(null);
                  setDraft((current) => ({ ...current, defaultAudioModel }));
                }}
              />
              <DefaultModelField
                label={words.defaultSpeechModel}
                value={draft.defaultSpeechModel}
                discovered={speechModels}
                onChange={(defaultSpeechModel) => {
                  setSaveOutcome(null);
                  setDraft((current) => ({ ...current, defaultSpeechModel }));
                }}
              />
              <DefaultModelField
                label={words.defaultShapeModel}
                value={draft.defaultShapeModel}
                discovered={shapeModels}
                onChange={(defaultShapeModel) => {
                  setSaveOutcome(null);
                  setDraft((current) => ({ ...current, defaultShapeModel }));
                }}
              />
            </>
          ) : (
            <p className="hint">{words.soundNeedsOpenAI}</p>
          )}
        </div>
      </fieldset>

      <div className="media-settings-actions">
        <button type="button" className="primary" disabled={saving || !dirty} onClick={() => void save()}>
          {saving ? words.saving : words.save}
        </button>
        {dirty && (
          <button type="button" disabled={saving} onClick={reset}>
            {words.reset}
          </button>
        )}
        {saveOutcome && (
          <span className={saveOutcome.ok ? "media-settings-status ok" : "media-settings-status error"} role={saveOutcome.ok ? "status" : "alert"}>
            {saveOutcome.text}
          </span>
        )}
      </div>
    </SettingsSection>
  );
}
