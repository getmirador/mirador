import { useEffect, useState, type Dispatch, type ReactNode } from "react";
import { lastActivityOf } from "../shared/conversation-order.ts";
import type { Conversation, PendingAsk } from "../shared/model.ts";
import { relativeTimeOf } from "../shared/relative-time.ts";
import { connection } from "./connection.ts";
import { homeSections, quickAskOf, waitingWordsOf } from "./home-sections.ts";
import { locale, t } from "./i18n/index.ts";
import { RunningTurnProgress } from "./RunningTurn.tsx";
import { shownTitle } from "./shown-title.ts";
import { statusDot, WaitingPill } from "./Sidebar.tsx";
import { StarterTasks, useStarterStart } from "./StarterTasks.tsx";
import type { AppAction, AppState } from "./state.ts";

const words = t.shell.home;
const RELATIVE_TIMES_REFRESHED_EVERY_MS = 60_000;

function useRefreshedRelativeTimes() {
  const [, setNow] = useState(Date.now);
  useEffect(() => {
    const ticking = setInterval(() => setNow(Date.now()), RELATIVE_TIMES_REFRESHED_EVERY_MS);
    return () => clearInterval(ticking);
  }, []);
}

interface HomeProps {
  state: AppState;
  dispatch: Dispatch<AppAction>;
}

/** The title is a button for the keyboard; its click reaches the row, which opens the conversation. */
function HomeRow({ conversation, state, dispatch, aside, children }: HomeProps & { conversation: Conversation; aside: ReactNode; children?: ReactNode }) {
  const workspaceName = state.workspaces.find(({ id }) => id === conversation.workspaceId)?.name;
  const delegated = state.conversations.filter(({ startedBy }) => startedBy?.conversationId === conversation.id);
  return (
    <li onClick={() => dispatch({ type: "select", conversationId: conversation.id })}>
      <div className="home-row-head">
        {statusDot(conversation, delegated)}
        <div className="home-row-line">
          <button type="button" className="home-row-title">
            {shownTitle(conversation)}
          </button>
          <span className="home-row-facts">
            {workspaceName && <span className="home-row-workspace">{workspaceName}</span>}
            {aside}
          </span>
        </div>
      </div>
      {children}
    </li>
  );
}

const LastActive = ({ conversation }: { conversation: Conversation }) => <span className="home-row-when">{relativeTimeOf(lastActivityOf(conversation), locale)}</span>;

function QuickAnswers({ ask }: { ask: PendingAsk }) {
  const [answeredItemId, setAnsweredItemId] = useState<string | null>(null);
  const answer = (label: string) => {
    if (connection.send({ type: "ask.answer", itemId: ask.itemId, label })) setAnsweredItemId(ask.itemId);
  };
  return (
    <div className="home-row-answers" onClick={(event) => event.stopPropagation()}>
      {ask.choices.map(({ label, description, recommended }) => (
        <button
          key={label}
          type="button"
          className={recommended ? "primary" : undefined}
          data-hint={description}
          disabled={answeredItemId === ask.itemId}
          onClick={() => answer(label)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function WaitingDetail({ conversation }: { conversation: Conversation }) {
  const said = waitingWordsOf(conversation);
  const quickAsk = quickAskOf(conversation);
  return (
    <>
      {said && <p className="home-row-words">{said}</p>}
      {quickAsk && <QuickAnswers ask={quickAsk} />}
    </>
  );
}

function HomeSection({ heading, className, conversations, row }: { heading: string; className?: string; conversations: Conversation[]; row: (conversation: Conversation) => ReactNode }) {
  if (conversations.length === 0) return null;
  return (
    <section className={className ? `home-section ${className}` : "home-section"} aria-label={heading}>
      <h3>{heading}</h3>
      <ul>{conversations.map(row)}</ul>
    </section>
  );
}

export function Home({ state, dispatch }: HomeProps) {
  useRefreshedRelativeTimes();
  const starter = useStarterStart(state, dispatch);
  // A start under way or failed stays on the starter tasks, though its folder is a workspace already.
  if (state.workspaces.length === 0 || starter.start) {
    const addAnotherFolder = () => {
      starter.forget();
      dispatch({ type: "open-overlay", overlay: { kind: "add-workspace" } });
    };
    return <StarterTasks start={starter.start} onStart={(prompt) => void starter.startWith(prompt)} onAnotherFolder={addAnotherFolder} />;
  }
  const { waiting, atWork, recent } = homeSections(state);
  const context = { state, dispatch };
  return (
    <div className="home">
      <div className="home-column">
        <h2>{t.shell.app.noConversation}</h2>
        {waiting.length === 0 && <p className="home-nothing-waits">{words.nothingWaits}</p>}
        <HomeSection
          heading={t.shell.sidebar.waitingForYou}
          className="home-waiting"
          conversations={waiting}
          row={(conversation) => (
            <HomeRow
              key={conversation.id}
              {...context}
              conversation={conversation}
              aside={
                <>
                  <WaitingPill waitingFor={conversation.waitingFor!} />
                  <LastActive conversation={conversation} />
                </>
              }
            >
              <WaitingDetail conversation={conversation} />
            </HomeRow>
          )}
        />
        <HomeSection
          heading={words.atWork}
          conversations={atWork}
          row={(conversation) => (
            <HomeRow
              key={conversation.id}
              {...context}
              conversation={conversation}
              aside={<RunningTurnProgress begunAt={conversation.turnBegunAt} activity={conversation.activity} />}
            />
          )}
        />
        <HomeSection
          heading={words.recent}
          conversations={recent}
          row={(conversation) => <HomeRow key={conversation.id} {...context} conversation={conversation} aside={<LastActive conversation={conversation} />} />}
        />
      </div>
    </div>
  );
}
