import { useEffect, useReducer, useState } from "react";
import { HostBanner, useConnectionStatus } from "./App.tsx";
import { connection } from "./connection.ts";
import { JoinMachine } from "./Devices.tsx";
import { HintLayer } from "./Hint.tsx";
import { t } from "./i18n/index.ts";
import { followTitleInDesktopApp, showMediaWindowTitle } from "./item-window.ts";
import { MediaStudio } from "./MediaStudio.tsx";
import { MediaStudioIcon } from "./MediaStudioIcon.tsx";
import { useConversationLayouts } from "./paneLayouts.ts";
import { startingAfreshOnDefaultBaseImage } from "./sandbox-starts-afresh.ts";
import { SettingsDialog } from "./Settings.tsx";
import { initialStateFor, reducer } from "./state.ts";

/** Standalone Media Studio window mounted at `#/media`. */
export function MediaWindow() {
  const [state, dispatch] = useReducer(reducer, null, initialStateFor);
  const status = useConnectionStatus();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const conversationLayouts = useConversationLayouts();

  useEffect(() => {
    followTitleInDesktopApp();
    showMediaWindowTitle();
    const unsubscribe = connection.onMessage((message) => dispatch({ type: "server", message }));
    connection.connect();
    return unsubscribe;
  }, []);

  if (status === "unauthorized") return <JoinMachine />;

  return (
    <div className="media-window">
      <HostBanner status={status} state={state} />
      <header className="media-window-header">
        <span className="media-window-title">
          <MediaStudioIcon /> {t.media.studio.title}
        </span>
      </header>
      <div className="media-window-body">
        <MediaStudio
          settings={state.mediaGenSettings}
          models={state.mediaModels}
          generations={state.mediaGenerations}
          previews={state.mediaPreviews}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      </div>
      {settingsOpen && (
        <SettingsDialog
          page="media"
          devices={state.devices}
          promptTemplates={state.promptTemplates}
          canvasUse={state.canvasUse}
          keepAwake={state.keepAwake}
          reminderMorning={state.reminderMorning}
          keepDeletedCanvas={state.keepDeletedCanvas}
          olderAfter={state.olderAfter}
          shareLasting={state.shareLasting}
          conversationsShown={state.conversationsShown}
          sideChatAccess={state.sideChatAccess}
          claudeProgram={state.claudeProgram}
          scriptProgram={state.scriptProgram}
          sandboxEngines={state.sandboxEngines}
          sandboxBaseImage={state.sandboxBaseImage}
          sandboxStartsAfresh={startingAfreshOnDefaultBaseImage(state)}
          editor={state.editor}
          terminalShells={state.terminalShells}
          machineName={state.machineName}
          computerName={state.computerName}
          pushRelay={state.pushRelay}
          gifSearch={state.gifSearch}
          avatar={state.avatar}
          you={state.people.find(({ id }) => id === state.you)}
          people={state.people}
          ownerId={state.ownerId}
          voiceSettings={state.voiceSettings}
          voiceEngine={state.voiceEngine}
          computerStatus={state.computerStatus}
          mediaGenSettings={state.mediaGenSettings}
          mediaModels={state.mediaModels}
          profiles={state.profiles}
          workspaces={state.workspaces}
          rooms={state.rooms}
          version={state.version}
          newerVersion={state.newerVersion}
          configFile={state.configFile}
          layoutDefault={conversationLayouts.layoutDefault}
          onChange={conversationLayouts.setLayoutDefault}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      <HintLayer />
    </div>
  );
}
