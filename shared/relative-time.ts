const formatters = new Map<string, Intl.RelativeTimeFormat>();

/** Making one costs far more than formatting with it, which a list of several hundred conversations would feel. */
function formatterFor(locale?: string, style?: Intl.RelativeTimeFormatStyle) {
  const key = `${locale} ${style}`;
  const formatter = formatters.get(key) ?? new Intl.RelativeTimeFormat(locale, { numeric: "auto", style });
  formatters.set(key, formatter);
  return formatter;
}

/** "5 minutes ago", "yesterday": minutes within the hour, hours within two days, days after that. */
export function relativeTimeOf(at: number, locale?: string, style?: Intl.RelativeTimeFormatStyle) {
  const relativeTime = formatterFor(locale, style);
  const minutes = Math.round((at - Date.now()) / 60_000);
  if (Math.abs(minutes) < 60) return relativeTime.format(minutes, "minute");
  if (Math.abs(minutes) < 48 * 60) return relativeTime.format(Math.round(minutes / 60), "hour");
  return relativeTime.format(Math.round(minutes / (24 * 60)), "day");
}
