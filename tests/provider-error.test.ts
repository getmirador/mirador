import { expect, test } from "bun:test";
import { isPassingProviderError } from "../shared/provider-error.ts";

test.each([
  "Internal error: API Error: 503 Service Unavailable",
  "API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}",
  "API Error: 429 Too many requests, not your usage limit",
  "OpenAI API error (408): the upstream took too long",
  "unexpected status 502 Bad Gateway: upstream",
  "RPC failed: UNAVAILABLE (code 503): no capacity left for this model",
  "Our servers are currently overloaded. Please try again later.",
  'Internal error: {"details":"socket hang up","status":502}',
  '{"error":{"code": 503,"status":"UNAVAILABLE"}}',
  "request failed, statusCode: 504",
  "Internal error: Upstream error: 502 Bad Gateway",
  "HTTP/1.1 503 Service Unavailable",
])("passes by itself: %s", (message) => expect(isPassingProviderError(message)).toBe(true));

test.each([
  "Internal error: API Error: 400 The model does not exist",
  "API Error: 401 Invalid authentication credentials",
  "API error (422): budget exceeded, the overloaded server returned 503 before",
  "The agent process ended with exit code 503",
  "The agent process exited with status 500",
  "HTTP 422: budget exceeded, server overloaded",
  '{"status":422,"message":"overloaded"}',
  "failed with status 600",
  "Read 500 files",
  "The build failed with an overloads error in types.ts",
  "ACP connection closed",
])("does not: %s", (message) => expect(isPassingProviderError(message)).toBe(false));
