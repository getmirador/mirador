import { useState } from "react";
import { formatDurationWith } from "../shared/duration.ts";
import { locale, t } from "./i18n/index.ts";

const STORAGE_KEY = "mirador-timestamps";

export function storedTimestampsShown(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "shown";
  } catch {
    return false;
  }
}

/** The stylesheet shows every line's time when set, and otherwise only the time of the line under the pointer. */
export function applyTimestampsShown(shown: boolean) {
  document.documentElement.dataset.timestamps = shown ? "shown" : "on-hover";
}

export function useTimestampsShown() {
  const [shown, setShown] = useState(storedTimestampsShown);
  const choose = (next: boolean) => {
    applyTimestampsShown(next);
    setShown(next);
    try {
      localStorage.setItem(STORAGE_KEY, next ? "shown" : "on-hover");
    } catch {}
  };
  return [shown, choose] as const;
}

const clockTime = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const fullTime = new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "medium" });

export const formatClockTime = (at: number) => clockTime.format(at);

const weekday = new Intl.DateTimeFormat(locale, { weekday: "long" });
/** When a usage limit resets: the time, with its day unless that is today. */
export const formatResetTime = (at: number) => (new Date(at).toDateString() === new Date().toDateString() ? formatClockTime(at) : `${weekday.format(at)} ${formatClockTime(at)}`);

export const formatDuration = (milliseconds: number) => formatDurationWith(milliseconds, t.chat.duration);
export const formatFullTime = (at: number) => fullTime.format(at);
