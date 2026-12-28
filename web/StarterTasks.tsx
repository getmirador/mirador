import { useRef, useState, type Dispatch, type FormEvent, type KeyboardEvent } from "react";
import { connection } from "./connection.ts";
import { hostErrorText } from "./host-error.ts";
import { t } from "./i18n/index.ts";
import type { AppAction, AppState } from "./state.ts";

const words = t.guidedStart;
const STARTER_FOLDER = "~/Mirador";

export type StarterStart = { status: "starting" } | { status: "failed"; problem: string } | null;

/** The folder is made by the host, where the user's home is. */
function starterFolder(profileId: string) {
  return connection.sendAndAwait(
    (requestId) => ({ type: "workspace.create", path: STARTER_FOLDER, profileId, requestId }),
    (message, requestId) => {
      if (message.type === "error" && message.requestId === requestId) throw new Error(hostErrorText(message));
      if (message.type !== "workspace.created" || message.requestId !== requestId) return undefined;
      if (!message.workspace) throw new Error(message.problem ?? "");
      return message.workspace;
    },
  );
}

/** Starts a conversation in the ready-made folder, on the profile the first screen made ready. */
export function useStarterStart({ profiles, guidedStart }: AppState, dispatch: Dispatch<AppAction>) {
  const [start, setStart] = useState<StarterStart>(null);
  const underWay = useRef(false);
  const startWith = async (prompt: string) => {
    if (underWay.current) return;
    underWay.current = true;
    setStart({ status: "starting" });
    const readyId = guidedStart?.step.phase === "ready" ? guidedStart.step.profileId : null;
    const profile = profiles.find(({ id }) => id === readyId) ?? profiles[0]!;
    try {
      const { id: workspaceId } = await starterFolder(profile.id);
      await connection.sendAndAwait(
        (requestId) => {
          dispatch({ type: "awaiting-conversation", workspaceId, requestId });
          return { type: "conversation.create", workspaceId, requestId, launch: { harness: profile.harness, profileId: profile.id }, prompt };
        },
        (message, requestId) => {
          if (message.type === "error" && message.requestId === requestId) throw new Error(hostErrorText(message));
          return message.type === "conversation.created" && message.requestId === requestId ? true : undefined;
        },
      );
      setStart(null);
    } catch (error) {
      setStart({ status: "failed", problem: (error as Error).message });
    } finally {
      underWay.current = false;
    }
  };
  return { start, startWith, forget: () => setStart(null) };
}

/** As in the message box: Enter sends, Shift+Enter starts a new line. */
function sendOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
  event.preventDefault();
  event.currentTarget.form?.requestSubmit();
}

export function StarterTasks({ start, onStart, onAnotherFolder }: { start: StarterStart; onStart: (prompt: string) => void; onAnotherFolder: () => void }) {
  const [text, setText] = useState("");
  const starting = start?.status === "starting";
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (text.trim()) onStart(text.trim());
  };
  return (
    <div className="guided">
      <div className="guided-column">
        <h2>{words.starterQuestion}</h2>
        <p>{words.starterIntro}</p>
        <ul className="starter-tasks">
          {words.starterTasks.map((task) => (
            <li key={task}>
              <button type="button" disabled={starting} onClick={() => onStart(`${task}${words.showOnCanvas}`)}>
                {task}
              </button>
            </li>
          ))}
        </ul>
        <form className="starter-form" onSubmit={send}>
          <textarea autoFocus rows={3} aria-label={words.writeHere} placeholder={words.writeHere} value={text} onChange={(event) => setText(event.target.value)} onKeyDown={sendOnEnter} />
          <button type="submit" className="primary" disabled={starting || !text.trim()}>
            {words.start}
          </button>
        </form>
        <p className="guided-busy" role="status">
          {starting ? words.starting : ""}
        </p>
        {start?.status === "failed" && (
          <>
            <p role="alert">{words.couldNotStart}</p>
            <details className="guided-log">
              <summary>{words.whatProgramSaid}</summary>
              <pre>{start.problem}</pre>
            </details>
          </>
        )}
        <p className="starter-folder">
          {words.folder}{" "}
          <button type="button" className="link" onClick={onAnotherFolder}>
            {words.anotherFolder}
          </button>
        </p>
      </div>
    </div>
  );
}
