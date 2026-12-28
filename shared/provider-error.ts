/**
 * The HTTP status an error names: "API Error: 503 …", pi's "gateway API error (408): …", Codex's "unexpected status 502 …",
 * Antigravity's "UNAVAILABLE (code 503): …", a status or code in JSON, "HTTP 502", or a status with its reason, as in
 * "Upstream error: 502 Bad Gateway". A program's exit status is none.
 */
const NAMED_STATUS = /(?:\bAPI error:? \(?|\bHTTP(?:\/[\d.]+)? |(?<!\bexit(?:ed with)? )\bstatus(?: ?code)?"?[:=]? ?|\(code |"code": ?)(\d{3})\b/i;
const STATUS_WITH_ITS_REASON = /\b(\d{3}) (?:Request Timeout|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i;

const passesByItself = (status: number) => status === 408 || status === 429 || (status >= 500 && status < 600);

/** Whether the model's provider failed in a way that usually passes by itself, as an overloaded server does, going by the first status the error names. */
export function isPassingProviderError(message: string): boolean {
  const status = (NAMED_STATUS.exec(message) ?? STATUS_WITH_ITS_REASON.exec(message))?.[1];
  return status === undefined ? /\boverloaded(?:_error)?\b/i.test(message) : passesByItself(Number(status));
}
