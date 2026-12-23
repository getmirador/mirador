import { useEffect, useState } from "react";
import type { Activity } from "../shared/model.ts";
import { cutWithEllipsis } from "../shared/text-cut.ts";
import { readableToolTitle } from "../shared/tool-title.ts";
import { oneLine } from "../shared/written-text.ts";
import { t } from "./i18n/index.ts";
import { toolTitlesOfPlugins } from "./plugin-settings.ts";
import { formatDuration } from "./timestamps.ts";

const STEP_TITLE_MAX = 80;

/** The tool call a running turn is at, numbered among the turn's calls; null between calls. */
export function currentStepText(activity: Activity | null) {
  if (activity?.kind !== "tool" || !activity.title) return null;
  const title = cutWithEllipsis(oneLine(readableToolTitle(activity.title, toolTitlesOfPlugins())), STEP_TITLE_MAX);
  return activity.toolCalls ? t.chat.timeline.step(activity.toolCalls, title) : title;
}

/** How long a turn has run and the step it is at, as "4 min · step 17: Run the login spec". */
export function RunningTurnProgress({ begunAt, activity }: { begunAt: number | undefined; activity: Activity | null }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const ticking = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(ticking);
  }, []);
  const elapsed = begunAt === undefined ? 0 : now - begunAt;
  const parts = [elapsed >= 1000 && formatDuration(elapsed), currentStepText(activity)].filter(Boolean);
  return parts.length > 0 ? <span className="running-turn-progress">{parts.join(" · ")}</span> : null;
}
