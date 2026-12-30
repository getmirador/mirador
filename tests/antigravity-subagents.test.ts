import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import {
  AntigravitySubagentLinks,
  AntigravitySubagentTracker,
  antigravityAppDataDir,
  classifyAntigravitySubagentRow,
  readAntigravitySubagentLaunch,
  readAntigravitySubagentSummaries,
  type AntigravitySubagentSummaryRow,
} from "../host/antigravity-subagents.ts";
import { ANTIGRAVITY_SUBAGENT_META_KEY } from "../shared/timeline.ts";

const tempFolders: string[] = [];

function makeTempDir() {
  const folder = mkdtempSync(join(tmpdir(), "mirador-agy-subagents-"));
  tempFolders.push(folder);
  return folder;
}

afterEach(() => {
  tempFolders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true }));
});

function writeChildTranscript(appDataDir: string, childId: string, sender: string, prompt: string) {
  const folder = join(appDataDir, "brain", childId, ".system_generated", "logs");
  mkdirSync(folder, { recursive: true });
  const content = `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T11:18:24Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${prompt}\n</SYSTEM_MESSAGE>`;
  writeFileSync(join(folder, "transcript.jsonl"), `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content })}\n`);
}

describe("Antigravity subagent links", () => {
  test("antigravityAppDataDir follows the profile's HOME", () => {
    expect(antigravityAppDataDir({ HOME: "/tmp/custom-home" })).toBe(join("/tmp/custom-home", ".gemini", "antigravity-cli"));
  });

  test("pairs parallel out-of-order subagents with their exact invoke_subagent call from child transcripts", () => {
    const appDataDir = makeTempDir();
    const parentSession = "63757cf8-af6d-4875-a63f-95db993e2bd8";
    const child117 = "0cdf8688-2808-4832-b8d6-60f43ab88484";
    const child119 = "c59719b3-d2d5-4f44-a030-7d18632a07af";
    writeChildTranscript(appDataDir, child117, parentSession, "Review PR #117 carefully.");
    writeChildTranscript(appDataDir, child119, parentSession, "Review PR #119 carefully.");

    const links = new AntigravitySubagentLinks((childId) => readAntigravitySubagentLaunch(appDataDir, childId));
    links.note({ sessionUpdate: "tool_call", toolCallId: "call_117", name: "invoke_subagent", title: "Run invoke_subagent", status: "in_progress", rawInput: { Role: "PR 117", Prompt: "Review PR #117 carefully." } } as acp.SessionUpdate);
    links.note({ sessionUpdate: "tool_call", toolCallId: "call_119", name: "invoke_subagent", title: "Run invoke_subagent", status: "in_progress", rawInput: { Role: "PR 119", Prompt: "Review PR #119 carefully." } } as acp.SessionUpdate);

    // Child 119 speaks first, before child 117.
    const update119 = links.annotate({ sessionUpdate: "tool_call", toolCallId: `${child119}:call_1`, title: "git diff", status: "pending" }, parentSession);
    const update117 = links.annotate({ sessionUpdate: "tool_call", toolCallId: `${child117}:call_2`, title: "git log", status: "pending" }, parentSession);
    const rootUpdate = links.annotate({ sessionUpdate: "tool_call", toolCallId: "call_root", title: "ls", status: "pending" }, parentSession);

    expect(update119._meta?.[ANTIGRAVITY_SUBAGENT_META_KEY]).toEqual({ id: child119, parentToolCallId: "call_119" });
    expect(update117._meta?.[ANTIGRAVITY_SUBAGENT_META_KEY]).toEqual({ id: child117, parentToolCallId: "call_117" });
    expect(rootUpdate._meta).toBeUndefined();
  });

  test("matches a truncated transcript prompt by its leading prefix and ignores another session's sender", () => {
    const appDataDir = makeTempDir();
    const parentSession = "63757cf8-af6d-4875-a63f-95db993e2bd8";
    const childOk = "11111111-1111-4111-8111-111111111111";
    const childForeign = "22222222-2222-4222-8222-222222222222";
    const longPrompt = `${"A".repeat(250)} full prompt tail`;
    writeChildTranscript(appDataDir, childOk, parentSession, `${"A".repeat(220)}...[truncated]`);
    writeChildTranscript(appDataDir, childForeign, "99999999-9999-4999-8999-999999999999", "Other prompt");

    const links = new AntigravitySubagentLinks((childId) => readAntigravitySubagentLaunch(appDataDir, childId));
    links.note({ sessionUpdate: "tool_call", toolCallId: "call_long", name: "invoke_subagent", title: "Run invoke_subagent", status: "in_progress", rawInput: { Prompt: longPrompt } } as acp.SessionUpdate);
    links.note({ sessionUpdate: "tool_call", toolCallId: "call_other", name: "invoke_subagent", title: "Run invoke_subagent", status: "in_progress", rawInput: { Prompt: "Other prompt" } } as acp.SessionUpdate);

    expect(links.resolve(childOk, parentSession)).toBe("call_long");
    expect(links.resolve(childForeign, parentSession)).toBeNull();
    expect(links.resolve("33333333-3333-4333-8333-333333333333", parentSession)).toBeNull();
  });

  test("prefers exact prompt match over a shared 200-char opening and falls back to prefix when truncated", () => {
    const appDataDir = makeTempDir();
    const parentSession = "63757cf8-af6d-4875-a63f-95db993e2bd8";
    const childA = "11111111-1111-4111-8111-111111111111";
    const childB = "22222222-2222-4222-8222-222222222222";
    const childTruncated = "33333333-3333-4333-8333-333333333333";
    const sharedOpening = "S".repeat(210);
    const promptA = `${sharedOpening} ending alpha`;
    const promptB = `${sharedOpening} ending beta`;
    const promptTruncated = `${"T".repeat(240)} ending gamma`;
    writeChildTranscript(appDataDir, childA, parentSession, promptA);
    writeChildTranscript(appDataDir, childB, parentSession, promptB);
    writeChildTranscript(appDataDir, childTruncated, parentSession, `${"T".repeat(210)}...[truncated]`);

    const links = new AntigravitySubagentLinks((childId) => readAntigravitySubagentLaunch(appDataDir, childId));
    links.note({ sessionUpdate: "tool_call", toolCallId: "call_a", name: "invoke_subagent", status: "in_progress", rawInput: { Prompt: promptA } } as acp.SessionUpdate);
    links.note({ sessionUpdate: "tool_call", toolCallId: "call_b", name: "invoke_subagent", status: "in_progress", rawInput: { Prompt: promptB } } as acp.SessionUpdate);
    links.note({ sessionUpdate: "tool_call", toolCallId: "call_t", name: "invoke_subagent", status: "in_progress", rawInput: { Prompt: promptTruncated } } as acp.SessionUpdate);

    // Child B resolves first and must match its exact ending rather than stealing call_a by shared prefix.
    expect(links.resolve(childB, parentSession)).toBe("call_b");
    expect(links.resolve(childA, parentSession)).toBe("call_a");
    expect(links.resolve(childTruncated, parentSession)).toBe("call_t");
  });

  test("restore locks previously persisted pairs so a new subagent with the identical prompt claims the new call and clears pending grandchild nulls", () => {
    const parentSession = "63757cf8-af6d-4875-a63f-95db993e2bd8";
    const oldChild = "11111111-1111-4111-8111-111111111111";
    const newChild = "22222222-2222-4222-8222-222222222222";
    const grandchild = "33333333-3333-4333-8333-333333333333";

    const links = new AntigravitySubagentLinks((childId) => {
      if (childId === oldChild || childId === newChild) return { sender: parentSession, prompt: "Identical task" };
      if (childId === grandchild) return { sender: oldChild, prompt: "Nested task" };
      return null;
    });
    links.note({ sessionUpdate: "tool_call", toolCallId: "call_old", name: "invoke_subagent", status: "in_progress", rawInput: { Prompt: "Identical task" } } as acp.SessionUpdate);
    links.note({ sessionUpdate: "tool_call", toolCallId: "call_new", name: "invoke_subagent", status: "in_progress", rawInput: { Prompt: "Identical task" } } as acp.SessionUpdate);
    links.note({ sessionUpdate: "tool_call", toolCallId: `${oldChild}:call_gc`, name: "invoke_subagent", status: "in_progress", rawInput: { Prompt: "Nested task" } } as acp.SessionUpdate);

    // Grandchild resolves to null before its parent is restored, then resolves once restore clears the cached null.
    expect(links.resolve(grandchild, parentSession)).toBeNull();
    links.restore(oldChild, "call_old");
    expect(links.resolve(oldChild, parentSession)).toBe("call_old");
    expect(links.resolve(newChild, parentSession)).toBe("call_new");
    expect(links.resolve(grandchild, parentSession)).toBe(`${oldChild}:call_gc`);
  });

  test("retries resolve when readLaunch initially returns null, caches null for foreign senders, and exposes toolCallInfo", () => {
    const parentSession = "63757cf8-af6d-4875-a63f-95db993e2bd8";
    const delayedChild = "44444444-4444-4444-8444-444444444444";
    const foreignChild = "55555555-5555-4555-8555-555555555555";
    const calls = new Map<string, number>();
    let delayedReady = false;

    const links = new AntigravitySubagentLinks((childId) => {
      calls.set(childId, (calls.get(childId) ?? 0) + 1);
      if (childId === delayedChild) {
        return delayedReady ? { sender: parentSession, prompt: "Delayed work" } : null;
      }
      if (childId === foreignChild) {
        return { sender: "99999999-9999-4999-8999-999999999999", prompt: "Delayed work" };
      }
      return null;
    });
    links.note({
      sessionUpdate: "tool_call",
      toolCallId: "call_delayed",
      name: "invoke_subagent",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Delayed", Prompt: "Delayed work" },
    } as acp.SessionUpdate);

    expect(links.toolCallInfo("call_delayed")).toEqual({
      name: "invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Delayed", Prompt: "Delayed work" },
    });
    expect(links.toolCallInfo("call_missing")).toBeUndefined();

    expect(links.resolve(delayedChild, parentSession)).toBeNull();
    delayedReady = true;
    expect(links.resolve(delayedChild, parentSession)).toBe("call_delayed");
    expect(calls.get(delayedChild)).toBe(2);

    expect(links.resolve(foreignChild, parentSession)).toBeNull();
    expect(links.resolve(foreignChild, parentSession)).toBeNull();
    expect(calls.get(foreignChild)).toBe(1);
  });

  test("does not permanently cache null for a nested grandchild before its parent resolves, both via resolve and reconcile", () => {
    const parentSession = "63757cf8-af6d-4875-a63f-95db993e2bd8";
    const childId = "44444444-4444-4444-8444-444444444444";
    const grandchildId = "55555555-5555-4555-8555-555555555555";

    // Direct resolve(): both with senderMayBeChild: true and clearing nullSenderByChild once parent resolves.
    let childReady = false;
    const directLinks = new AntigravitySubagentLinks((id) => {
      if (id === childId) return childReady ? { sender: parentSession, prompt: "Parent work" } : null;
      if (id === grandchildId) return { sender: childId, prompt: "Grandchild work" };
      return null;
    });
    directLinks.note({
      sessionUpdate: "tool_call",
      toolCallId: "call_child",
      name: "invoke_subagent",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Prompt: "Parent work" },
    } as acp.SessionUpdate);
    directLinks.note({
      sessionUpdate: "tool_call",
      toolCallId: `${childId}:call_grand`,
      name: "invoke_subagent",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Prompt: "Grandchild work" },
    } as acp.SessionUpdate);

    // Without senderMayBeChild, null is cached temporarily; with senderMayBeChild, it is not cached at all.
    expect(directLinks.resolve(grandchildId, parentSession, { senderMayBeChild: true })).toBeNull();
    expect(directLinks.resolve(grandchildId, parentSession)).toBeNull();
    expect(directLinks.resolve(childId, parentSession)).toBeNull();
    childReady = true;
    expect(directLinks.resolve(childId, parentSession)).toBe("call_child");
    expect(directLinks.resolve(grandchildId, parentSession)).toBe(`${childId}:call_grand`);

    // Via tracker.reconcile(): tick 1 has unflushed child transcript, tick 2 flushes it and both reconcile.
    let flushed = false;
    const reconcileLinks = new AntigravitySubagentLinks((id) => {
      if (id === childId) return flushed ? { sender: parentSession, prompt: "Parent work" } : null;
      if (id === grandchildId) return { sender: childId, prompt: "Grandchild work" };
      return null;
    });
    reconcileLinks.note({
      sessionUpdate: "tool_call",
      toolCallId: "call_child",
      name: "invoke_subagent",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Prompt: "Parent work" },
    } as acp.SessionUpdate);
    reconcileLinks.note({
      sessionUpdate: "tool_call",
      toolCallId: `${childId}:call_grand`,
      name: "invoke_subagent",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Prompt: "Grandchild work" },
    } as acp.SessionUpdate);
    const tracker = new AntigravitySubagentTracker();
    const rows = [
      summaryRow({ conversationId: childId, parentConversationId: parentSession, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 3 }),
      summaryRow({ conversationId: grandchildId, parentConversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 3 }),
    ];
    expect(tracker.reconcile(rows, reconcileLinks, parentSession, { turnEnded: false })).toEqual([]);
    flushed = true;
    expect(tracker.reconcile(rows, reconcileLinks, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_child", childSessionId: childId, status: "completed" },
      { toolCallId: `${childId}:call_grand`, childSessionId: grandchildId, status: "completed" },
    ]);
  });

  test("note drops non-tracked tool calls and tracks status on invoke_subagent, send_message, and manage_subagents", () => {
    const links = new AntigravitySubagentLinks(() => null);
    links.note({
      sessionUpdate: "tool_call",
      toolCallId: "call_write",
      title: "Write",
      status: "in_progress",
      rawInput: { CodeContent: "large payload" },
    } as acp.SessionUpdate);
    links.note({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_write",
      name: "write_to_file",
      status: "completed",
    } as acp.SessionUpdate);
    expect(links.toolCallInfo("call_write")).toBeUndefined();

    links.note({
      sessionUpdate: "tool_call",
      toolCallId: "call_invoke",
      name: "invoke_subagent",
      status: "in_progress",
      rawInput: { Prompt: "Work" },
    } as acp.SessionUpdate);
    links.note({
      sessionUpdate: "tool_call",
      toolCallId: "call_send",
      name: "send_message",
      status: "in_progress",
      rawInput: { Recipient: "child-1", Message: "Hi" },
    } as acp.SessionUpdate);
    links.note({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_send",
      status: "completed",
    } as acp.SessionUpdate);
    links.note({
      sessionUpdate: "tool_call",
      toolCallId: "call_manage",
      name: "manage_subagents",
      status: "completed",
      rawInput: { Action: "kill_all" },
    } as acp.SessionUpdate);

    expect(links.toolCallInfo("call_invoke")).toEqual({ name: "invoke_subagent", status: "in_progress", rawInput: { Prompt: "Work" } });
    expect(links.toolCallInfo("call_send")).toEqual({ name: "send_message", status: "completed", rawInput: { Recipient: "child-1", Message: "Hi" } });
    expect(links.toolCallInfo("call_manage")).toEqual({ name: "manage_subagents", status: "completed", rawInput: { Action: "kill_all" } });
  });
});

function summaryRow(overrides: Partial<AntigravitySubagentSummaryRow> & Pick<AntigravitySubagentSummaryRow, "conversationId">): AntigravitySubagentSummaryRow {
  return {
    parentConversationId: "root-session",
    status: "CASCADE_RUN_STATUS_IDLE",
    notFullyIdle: false,
    hasWaitingSteps: false,
    killed: false,
    stepCount: 0,
    ...overrides,
  };
}

function createSummariesDb(appDataDir: string, schemaSql?: string): Database {
  const db = new Database(join(appDataDir, "conversation_summaries.db"));
  db.run("PRAGMA journal_mode = WAL");
  db.run(
    schemaSql ??
      `CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL,
        spawner_conversation_id TEXT NOT NULL DEFAULT '',
        non_top_level INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        has_waiting_steps INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0
      )`,
  );
  return db;
}

describe("classifyAntigravitySubagentRow", () => {
  test.each([
    ["CASCADE_RUN_STATUS_RUNNING", {}, "running"],
    ["CASCADE_RUN_STATUS_BUSY", {}, "running"],
    ["CASCADE_RUN_STATUS_CANCELING", {}, "running"],
    ["CASCADE_RUN_STATUS_IDLE", { notFullyIdle: true }, "running"],
    ["CASCADE_RUN_STATUS_IDLE", { hasWaitingSteps: true }, "running"],
    ["CASCADE_RUN_STATUS_IDLE", {}, "idle"],
    ["CASCADE_RUN_STATUS_IDLE", { killed: true }, "killed"],
    ["CASCADE_RUN_STATUS_RUNNING", { killed: true }, "killed"],
    ["", {}, null],
    ["CASCADE_RUN_STATUS_UNSPECIFIED", {}, null],
    ["CASCADE_RUN_STATUS_UNKNOWN_FUTURE", {}, null],
  ] as const)("classifies %s with %j as %s", (status, flags, expected) => {
    expect(classifyAntigravitySubagentRow(summaryRow({ conversationId: "c1", status, ...flags }))).toBe(expected);
  });
});

describe("readAntigravitySubagentSummaries", () => {
  test("reads children linked by parent_conversation_id even when spawner_conversation_id is empty and non_top_level is 0", () => {
    const appDataDir = makeTempDir();
    const db = createSummariesDb(appDataDir);
    try {
      db.run(
        `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, spawner_conversation_id, non_top_level, status, not_fully_idle, has_waiting_steps, killed, step_count)
         VALUES (?1, ?2, '', 0, ?3, 1, 0, 0, 3)`,
        ["child-1", "root-1", "CASCADE_RUN_STATUS_RUNNING"],
      );
      expect(readAntigravitySubagentSummaries(appDataDir, "root-1")).toEqual([
        {
          conversationId: "child-1",
          parentConversationId: "root-1",
          status: "CASCADE_RUN_STATUS_RUNNING",
          notFullyIdle: true,
          hasWaitingSteps: false,
          killed: false,
          stepCount: 3,
        },
      ]);
    } finally {
      db.close();
    }
  });

  test("sees live WAL updates committed without checkpointing while the writer stays open", () => {
    const appDataDir = makeTempDir();
    const db = createSummariesDb(appDataDir);
    try {
      db.run(
        `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, step_count)
         VALUES ('child-wal', 'root-wal', 'CASCADE_RUN_STATUS_RUNNING', 1)`,
      );
      expect(readAntigravitySubagentSummaries(appDataDir, "root-wal")).toEqual([
        summaryRow({ conversationId: "child-wal", parentConversationId: "root-wal", status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 1 }),
      ]);

      db.run(
        `UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', step_count = 4 WHERE conversation_id = 'child-wal'`,
      );
      expect(readAntigravitySubagentSummaries(appDataDir, "root-wal")).toEqual([
        summaryRow({ conversationId: "child-wal", parentConversationId: "root-wal", status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 }),
      ]);
    } finally {
      db.close();
    }
  });

  test("orders nested descendants parent-before-child and terminates on cyclic parent_conversation_id", () => {
    const appDataDir = makeTempDir();
    const db = createSummariesDb(appDataDir);
    try {
      const insert = db.query(
        `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status, step_count)
         VALUES (?1, ?2, ?3, ?4)`,
      );
      insert.run("root", "child-a", "CASCADE_RUN_STATUS_RUNNING", 1);
      insert.run("child-b", "root", "CASCADE_RUN_STATUS_IDLE", 2);
      insert.run("child-a", "root", "CASCADE_RUN_STATUS_IDLE", 3);
      insert.run("grandchild", "child-a", "CASCADE_RUN_STATUS_RUNNING", 4);
      insert.run("cyc-1", "cyc-2", "CASCADE_RUN_STATUS_IDLE", 1);
      insert.run("cyc-2", "child-b", "CASCADE_RUN_STATUS_IDLE", 1);
      db.run(`UPDATE conversation_summaries SET parent_conversation_id = 'cyc-1' WHERE conversation_id = 'cyc-2'`);
      insert.run("unrelated", "other-root", "CASCADE_RUN_STATUS_IDLE", 9);

      const rows = readAntigravitySubagentSummaries(appDataDir, "root");
      expect(rows?.map((row) => row.conversationId)).toEqual(["child-a", "child-b", "grandchild"]);
    } finally {
      db.close();
    }
  });

  test("returns null when the DB, table, or required columns are missing, and defaults missing optional columns to 0", () => {
    const missingDir = makeTempDir();
    expect(readAntigravitySubagentSummaries(missingDir, "root")).toBeNull();

    const noTableDir = makeTempDir();
    const noTableDb = createSummariesDb(noTableDir, `CREATE TABLE other_table (id TEXT PRIMARY KEY)`);
    try {
      expect(readAntigravitySubagentSummaries(noTableDir, "root")).toBeNull();
    } finally {
      noTableDb.close();
    }

    const missingRequiredDir = makeTempDir();
    const missingRequiredDb = createSummariesDb(
      missingRequiredDir,
      `CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT NOT NULL)`,
    );
    try {
      expect(readAntigravitySubagentSummaries(missingRequiredDir, "root")).toBeNull();
    } finally {
      missingRequiredDb.close();
    }

    const minimalDir = makeTempDir();
    const minimalDb = createSummariesDb(
      minimalDir,
      `CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT NOT NULL, status TEXT NOT NULL)`,
    );
    try {
      minimalDb.run(
        `INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status) VALUES ('child-min', 'root-min', 'CASCADE_RUN_STATUS_IDLE')`,
      );
      expect(readAntigravitySubagentSummaries(minimalDir, "root-min")).toEqual([
        {
          conversationId: "child-min",
          parentConversationId: "root-min",
          status: "CASCADE_RUN_STATUS_IDLE",
          notFullyIdle: false,
          hasWaitingSteps: false,
          killed: false,
          stepCount: 0,
        },
      ]);
    } finally {
      minimalDb.close();
    }
  });
});

describe("AntigravitySubagentTracker", () => {
  const parentSession = "root-session";

  function linksFor(entries: { toolCallId: string; childId: string; prompt: string }[]) {
    const byChild = new Map(entries.map(({ childId, prompt }) => [childId, { sender: parentSession, prompt }]));
    const links = new AntigravitySubagentLinks((childId) => byChild.get(childId) ?? null);
    for (const { toolCallId, prompt } of entries) {
      links.note({
        sessionUpdate: "tool_call",
        toolCallId,
        name: "invoke_subagent",
        title: "Run invoke_subagent",
        status: "in_progress",
        rawInput: { Prompt: prompt },
      } as acp.SessionUpdate);
    }
    return links;
  }

  test("ignores a brand-new IDLE row at stepCount 1 and emits only completed on mid-turn RUNNING to IDLE", () => {
    const childId = "child-1";
    const links = linksFor([{ toolCallId: "call_1", childId, prompt: "One" }]);
    const tracker = new AntigravitySubagentTracker();

    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 1 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 3 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_1", childSessionId: childId, status: "completed" },
    ]);
    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 3 })], links, parentSession, { turnEnded: false })).toEqual([]);
  });

  test("emits running when still active at turnEnded and completed once DB goes IDLE", () => {
    const childId = "child-1";
    const links = linksFor([{ toolCallId: "call_1", childId, prompt: "One" }]);
    const tracker = new AntigravitySubagentTracker();

    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 })], links, parentSession, { turnEnded: true })).toEqual([
      { toolCallId: "call_1", childSessionId: childId, status: "running" },
    ]);
    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 3 })], links, parentSession, { turnEnded: true })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 })], links, parentSession, { turnEnded: true })).toEqual([
      { toolCallId: "call_1", childSessionId: childId, status: "completed" },
    ]);
  });

  test("noteSentMessage suppresses stale pre-resume IDLE until the child runs or stepCount advances by at least 2", () => {
    const childA = "child-a";
    const childB = "child-b";
    const childC = "child-c";
    const links = linksFor([
      { toolCallId: "call_a", childId: childA, prompt: "A" },
      { toolCallId: "call_b", childId: childB, prompt: "B" },
      { toolCallId: "call_c", childId: childC, prompt: "C" },
    ]);
    const tracker = new AntigravitySubagentTracker();

    // Child A: already completed at stepCount 4, then woken up; settles after RUNNING -> IDLE.
    expect(tracker.reconcile([summaryRow({ conversationId: childA, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_a", childSessionId: childA, status: "completed" },
    ]);
    tracker.noteSentMessage(childA);
    expect(tracker.reconcile([summaryRow({ conversationId: childA, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childA, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 5 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childA, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 5 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childA, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 5 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_a", childSessionId: childA, status: "completed" },
    ]);

    // Child B: noteSentMessage called before first reconcile; settles once stepCount jumps by >= 2.
    tracker.noteSentMessage(childB);
    expect(tracker.reconcile([summaryRow({ conversationId: childB, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childB, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 5 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childB, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 6 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_b", childSessionId: childB, status: "completed" },
    ]);

    // Child C: killed child ignores noteSentMessage.
    expect(tracker.reconcile([summaryRow({ conversationId: childC, status: "CASCADE_RUN_STATUS_IDLE", killed: true, stepCount: 2 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_c", childSessionId: childC, status: "killed" },
    ]);
    tracker.noteSentMessage(childC);
    expect(tracker.reconcile([summaryRow({ conversationId: childC, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 10 })], links, parentSession, { turnEnded: false })).toEqual([]);
  });

  test("unknown cascade statuses emit nothing even when turnEnded is true, while still binding childSessionId", () => {
    const childEmpty = "child-empty";
    const childUnspecified = "child-unspec";
    const childFuture = "child-future";
    const links = linksFor([
      { toolCallId: "call_empty", childId: childEmpty, prompt: "Empty" },
      { toolCallId: "call_unspec", childId: childUnspecified, prompt: "Unspec" },
      { toolCallId: "call_future", childId: childFuture, prompt: "Future" },
    ]);
    const tracker = new AntigravitySubagentTracker();
    tracker.noteInvoked("call_empty");

    const rows = [
      summaryRow({ conversationId: childEmpty, status: "", stepCount: 5 }),
      summaryRow({ conversationId: childUnspecified, status: "CASCADE_RUN_STATUS_UNSPECIFIED", stepCount: 5 }),
      summaryRow({ conversationId: childFuture, status: "CASCADE_RUN_STATUS_UNKNOWN_FUTURE", stepCount: 5 }),
    ];
    expect(tracker.reconcile(rows, links, parentSession, { turnEnded: true })).toEqual([]);
    expect(tracker.reconcile(rows, links, parentSession, { turnEnded: false })).toEqual([]);

    // childSessionId was bound despite unknown status, so noteCancelled includes it.
    expect(tracker.noteCancelled()).toEqual([
      { toolCallId: "call_empty", childSessionId: childEmpty, status: "stopped" },
      { toolCallId: "call_unspec", childSessionId: childUnspecified, status: "stopped" },
      { toolCallId: "call_future", childSessionId: childFuture, status: "stopped" },
    ]);
  });

  test("noteCancelled emits stopped for active, outliving, and unpolled subagents, skips completed and killed, ignores stale DB rows, and allows revival", () => {
    const childActive = "child-active";
    const childOutliving = "child-outliving";
    const childCompleted = "child-completed";
    const childKilled = "child-killed";
    const links = linksFor([
      { toolCallId: "call_active", childId: childActive, prompt: "Active" },
      { toolCallId: "call_outliving", childId: childOutliving, prompt: "Outliving" },
      { toolCallId: "call_unpolled", childId: "child-unpolled", prompt: "Unpolled" },
      { toolCallId: "call_completed", childId: childCompleted, prompt: "Completed" },
      { toolCallId: "call_killed", childId: childKilled, prompt: "Killed" },
    ]);
    const tracker = new AntigravitySubagentTracker();

    tracker.noteInvoked("call_unpolled");
    expect(
      tracker.reconcile(
        [
          summaryRow({ conversationId: childActive, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 }),
          summaryRow({ conversationId: childOutliving, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 }),
          summaryRow({ conversationId: childCompleted, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 }),
          summaryRow({ conversationId: childKilled, status: "CASCADE_RUN_STATUS_IDLE", killed: true, stepCount: 2 }),
        ],
        links,
        parentSession,
        { turnEnded: false },
      ),
    ).toEqual([
      { toolCallId: "call_completed", childSessionId: childCompleted, status: "completed" },
      { toolCallId: "call_killed", childSessionId: childKilled, status: "killed" },
    ]);
    // Move childOutliving to emitted === "running".
    expect(
      tracker.reconcile(
        [summaryRow({ conversationId: childOutliving, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 3 })],
        links,
        parentSession,
        { turnEnded: true },
      ),
    ).toEqual([{ toolCallId: "call_outliving", childSessionId: childOutliving, status: "running" }]);

    const cancelled = tracker.noteCancelled();
    expect(cancelled).toEqual([
      { toolCallId: "call_unpolled", status: "stopped" },
      { toolCallId: "call_active", childSessionId: childActive, status: "stopped" },
      { toolCallId: "call_outliving", childSessionId: childOutliving, status: "stopped" },
    ]);
    expect("childSessionId" in cancelled[0]!).toBe(false);
    expect(tracker.noteCancelled()).toEqual([]);

    // Stale RUNNING and IDLE DB rows do not resurrect stopped subagents.
    expect(
      tracker.reconcile(
        [
          summaryRow({ conversationId: childActive, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 3 }),
          summaryRow({ conversationId: childOutliving, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 6 }),
        ],
        links,
        parentSession,
        { turnEnded: true },
      ),
    ).toEqual([]);

    // send_message revives a Stop-cancelled subagent and tracks it through RUNNING -> IDLE completion.
    tracker.noteSentMessage(childActive);
    expect(tracker.reconcile([summaryRow({ conversationId: childActive, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 3 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childActive, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 4 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childActive, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 5 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_active", childSessionId: childActive, status: "completed" },
    ]);

    // Killed remains final even after send_message.
    tracker.noteSentMessage(childKilled);
    expect(tracker.reconcile([summaryRow({ conversationId: childKilled, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 10 })], links, parentSession, { turnEnded: true })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childKilled, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 12 })], links, parentSession, { turnEnded: true })).toEqual([]);
  });

  test("only killed is final: stopped seeded from restart or error is revived by noteSentMessage before first reconcile, while killed is not", () => {
    const childStopped = "child-stopped-seeded";
    const childKilled = "child-killed-seeded";
    const childKilledDb = "child-killed-db";
    const links = linksFor([
      { toolCallId: "call_stopped", childId: childStopped, prompt: "Stopped" },
      { toolCallId: "call_killed", childId: childKilled, prompt: "Killed" },
      { toolCallId: "call_killed_db", childId: childKilledDb, prompt: "Killed DB" },
    ]);
    const tracker = new AntigravitySubagentTracker();
    tracker.seed(
      new Map([
        ["call_stopped", "stopped"],
        ["call_killed", "killed"],
      ]),
    );

    // Without send_message, stale RUNNING / IDLE do not resurrect seeded stopped.
    expect(tracker.reconcile([summaryRow({ conversationId: childStopped, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 })], links, parentSession, { turnEnded: true })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childStopped, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 })], links, parentSession, { turnEnded: true })).toEqual([]);

    // Tracked stopped child IS revived by noteSentMessage.
    tracker.noteSentMessage(childStopped);
    expect(tracker.reconcile([summaryRow({ conversationId: childStopped, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 5 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childStopped, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 6 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childStopped, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 7 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_stopped", childSessionId: childStopped, status: "completed" },
    ]);

    // Pre-first-reconcile revival works for seeded stopped, fails for seeded killed, and killed=true in DB still emits killed.
    const freshTracker = new AntigravitySubagentTracker();
    freshTracker.seed(
      new Map([
        ["call_stopped", "stopped"],
        ["call_killed", "killed"],
      ]),
    );
    freshTracker.noteSentMessage(childStopped);
    freshTracker.noteSentMessage(childKilled);
    freshTracker.noteSentMessage(childKilledDb);

    expect(
      freshTracker.reconcile(
        [
          summaryRow({ conversationId: childStopped, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 }),
          summaryRow({ conversationId: childKilled, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 }),
          summaryRow({ conversationId: childKilledDb, status: "CASCADE_RUN_STATUS_IDLE", killed: true, stepCount: 4 }),
        ],
        links,
        parentSession,
        { turnEnded: false },
      ),
    ).toEqual([{ toolCallId: "call_killed_db", childSessionId: childKilledDb, status: "killed" }]);

    expect(
      freshTracker.reconcile(
        [
          summaryRow({ conversationId: childStopped, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 6 }),
          summaryRow({ conversationId: childKilled, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 10 }),
          summaryRow({ conversationId: childKilledDb, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 10 }),
        ],
        links,
        parentSession,
        { turnEnded: false },
      ),
    ).toEqual([{ toolCallId: "call_stopped", childSessionId: childStopped, status: "completed" }]);
  });

  test("emits killed when killed in DB and suppresses duplicates after noteManagedKill", () => {
    const childKilledInDb = "child-db";
    const childKillOne = "child-one";
    const childKillBeforeFirstPoll = "child-early";
    const childKillAll = "child-all";
    const links = linksFor([
      { toolCallId: "call_db", childId: childKilledInDb, prompt: "DB" },
      { toolCallId: "call_one", childId: childKillOne, prompt: "One" },
      { toolCallId: "call_early", childId: childKillBeforeFirstPoll, prompt: "Early" },
      { toolCallId: "call_all", childId: childKillAll, prompt: "All" },
    ]);
    const tracker = new AntigravitySubagentTracker();

    expect(tracker.reconcile([summaryRow({ conversationId: childKilledInDb, status: "CASCADE_RUN_STATUS_RUNNING", killed: true, stepCount: 2 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_db", childSessionId: childKilledInDb, status: "killed" },
    ]);
    expect(tracker.reconcile([summaryRow({ conversationId: childKilledInDb, status: "CASCADE_RUN_STATUS_IDLE", killed: true, stepCount: 2 })], links, parentSession, { turnEnded: false })).toEqual([]);

    expect(tracker.reconcile([summaryRow({ conversationId: childKillOne, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.noteManagedKill({ Action: "kill", ConversationIds: [childKillOne] })).toEqual([
      { toolCallId: "call_one", childSessionId: childKillOne, status: "killed" },
    ]);
    expect(tracker.noteManagedKill({ Action: "kill", ConversationIds: [childKillOne] })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childKillOne, status: "CASCADE_RUN_STATUS_IDLE", killed: true, stepCount: 2 })], links, parentSession, { turnEnded: false })).toEqual([]);

    expect(tracker.noteManagedKill({ Action: "kill", ConversationIds: [childKillBeforeFirstPoll] })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childKillBeforeFirstPoll, status: "CASCADE_RUN_STATUS_IDLE", killed: true, stepCount: 3 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_early", childSessionId: childKillBeforeFirstPoll, status: "killed" },
    ]);
    expect(tracker.reconcile([summaryRow({ conversationId: childKillBeforeFirstPoll, status: "CASCADE_RUN_STATUS_IDLE", killed: true, stepCount: 3 })], links, parentSession, { turnEnded: false })).toEqual([]);

    expect(tracker.reconcile([summaryRow({ conversationId: childKillAll, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.noteManagedKill({ Action: "kill_all" })).toEqual([
      { toolCallId: "call_all", childSessionId: childKillAll, status: "killed" },
    ]);
    expect(tracker.noteManagedKill({ Action: "kill_all" })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childKillAll, status: "CASCADE_RUN_STATUS_IDLE", killed: true, stepCount: 2 })], links, parentSession, { turnEnded: false })).toEqual([]);
  });

  test("noteTurnEnded keeps a later Stop off a subagent no status came for, which still shows running once its row says so", () => {
    const childId = "child-unknown";
    const links = linksFor([{ toolCallId: "call_unknown", childId, prompt: "Unknown" }]);
    const tracker = new AntigravitySubagentTracker();
    tracker.noteInvoked("call_unknown");
    tracker.noteInvoked("call_never_paired");
    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_UNSPECIFIED", stepCount: 4 })], links, parentSession, { turnEnded: true })).toEqual([]);

    tracker.noteTurnEnded();
    expect(tracker.noteCancelled()).toEqual([]);

    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 5 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_unknown", childSessionId: childId, status: "running" },
    ]);
    tracker.noteTurnEnded();
    expect(tracker.noteCancelled()).toEqual([{ toolCallId: "call_unknown", childSessionId: childId, status: "stopped" }]);
  });

  test("noteCancelled clears pending resumedRecipients so a pre-poll send_message cancelled before reconcile does not revive later", () => {
    const childId = "child-cancelled-resume";
    const links = linksFor([{ toolCallId: "call_res", childId, prompt: "Resume" }]);
    const tracker = new AntigravitySubagentTracker();
    tracker.seed(new Map([["call_res", "stopped"]]));

    tracker.noteSentMessage(childId);
    expect(tracker.noteCancelled()).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 5 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 6 })], links, parentSession, { turnEnded: true })).toEqual([]);
  });

  test("noteManagedKill kill_all skips already-stopped subagents while explicit kill still transitions stopped to killed", () => {
    const childStoppedForAll = "child-stopped-all";
    const childStoppedForOne = "child-stopped-one";
    const childRunning = "child-running-all";
    const links = linksFor([
      { toolCallId: "call_stopped_all", childId: childStoppedForAll, prompt: "Stopped all" },
      { toolCallId: "call_stopped_one", childId: childStoppedForOne, prompt: "Stopped one" },
      { toolCallId: "call_running_all", childId: childRunning, prompt: "Running all" },
    ]);
    const tracker = new AntigravitySubagentTracker();
    tracker.reconcile(
      [
        summaryRow({ conversationId: childStoppedForAll, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 }),
        summaryRow({ conversationId: childStoppedForOne, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 }),
        summaryRow({ conversationId: childRunning, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 }),
      ],
      links,
      parentSession,
      { turnEnded: false },
    );
    expect(tracker.noteCancelled()).toEqual([
      { toolCallId: "call_stopped_all", childSessionId: childStoppedForAll, status: "stopped" },
      { toolCallId: "call_stopped_one", childSessionId: childStoppedForOne, status: "stopped" },
      { toolCallId: "call_running_all", childSessionId: childRunning, status: "stopped" },
    ]);

    // Revive only childRunning so it is active when kill_all runs.
    tracker.noteSentMessage(childRunning);
    expect(tracker.noteManagedKill({ Action: "kill_all" })).toEqual([
      { toolCallId: "call_running_all", childSessionId: childRunning, status: "killed" },
    ]);
    expect(tracker.noteManagedKill({ Action: "kill", ConversationIds: [childStoppedForOne] })).toEqual([
      { toolCallId: "call_stopped_one", childSessionId: childStoppedForOne, status: "killed" },
    ]);
  });

  test("killed in DB does not overwrite an already-completed subagent back to killed", () => {
    const childId = "child-already-done";
    const links = linksFor([{ toolCallId: "call_done", childId, prompt: "Done" }]);
    const tracker = new AntigravitySubagentTracker();

    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 4 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_done", childSessionId: childId, status: "completed" },
    ]);
    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", killed: true, stepCount: 4 })], links, parentSession, { turnEnded: false })).toEqual([]);
    expect(tracker.noteManagedKill({ Action: "kill", ConversationIds: [childId] })).toEqual([]);
    expect(tracker.noteManagedKill({ Action: "kill_all" })).toEqual([]);
  });

  test("seed prevents duplicate completed after reopen and lets seeded running settle on IDLE at stepCount 1", () => {
    const childDone = "child-done";
    const childRunning = "child-running";
    const links = linksFor([
      { toolCallId: "call_done", childId: childDone, prompt: "Done" },
      { toolCallId: "call_running", childId: childRunning, prompt: "Running" },
    ]);
    const tracker = new AntigravitySubagentTracker();
    tracker.seed(
      new Map([
        ["call_done", "completed"],
        ["call_running", "running"],
      ]),
    );

    expect(
      tracker.reconcile(
        [
          summaryRow({ conversationId: childDone, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 5 }),
          summaryRow({ conversationId: childRunning, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 1 }),
        ],
        links,
        parentSession,
        { turnEnded: true },
      ),
    ).toEqual([{ toolCallId: "call_running", childSessionId: childRunning, status: "completed" }]);
  });

  test("hasActive tracks pending, running, and resumed recipients and settles on completion or cancel", () => {
    const childId = "child-active-flag";
    const links = linksFor([{ toolCallId: "call_flag", childId, prompt: "Flag" }]);
    const tracker = new AntigravitySubagentTracker();

    expect(tracker.hasActive()).toBe(false);
    tracker.noteInvoked("call_flag");
    expect(tracker.hasActive()).toBe(true);

    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 })], links, parentSession, { turnEnded: true })).toEqual([
      { toolCallId: "call_flag", childSessionId: childId, status: "running" },
    ]);
    expect(tracker.hasActive()).toBe(true);

    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 3 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_flag", childSessionId: childId, status: "completed" },
    ]);
    expect(tracker.hasActive()).toBe(false);

    tracker.noteSentMessage(childId);
    expect(tracker.hasActive()).toBe(true);
    tracker.noteCancelled();
    expect(tracker.hasActive()).toBe(false);

    const unknownChild = "child-resumed-unknown";
    tracker.noteSentMessage(unknownChild);
    expect(tracker.hasActive()).toBe(true);
    tracker.noteCancelled();
    expect(tracker.hasActive()).toBe(false);
  });

  test("noteFailed drops an invocation only before its child has been seen running", () => {
    const childId = "child-failed";
    const links = linksFor([{ toolCallId: "call_fail_early", childId, prompt: "Early" }]);
    const tracker = new AntigravitySubagentTracker();

    tracker.noteInvoked("call_fail_early");
    expect(tracker.hasActive()).toBe(true);
    tracker.noteFailed("call_fail_early");
    expect(tracker.hasActive()).toBe(false);

    // Once the child has been seen running, noteFailed must not drop it.
    tracker.noteInvoked("call_fail_early");
    tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_RUNNING", stepCount: 2 })], links, parentSession, { turnEnded: false });
    tracker.noteFailed("call_fail_early");
    expect(tracker.hasActive()).toBe(true);
    expect(tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 3 })], links, parentSession, { turnEnded: false })).toEqual([
      { toolCallId: "call_fail_early", childSessionId: childId, status: "completed" },
    ]);
    expect(tracker.hasActive()).toBe(false);
  });

  test("noteTurnEnded clears pending resumedRecipients so a send_message without a poll does not block future turns", () => {
    const tracker = new AntigravitySubagentTracker();
    tracker.noteSentMessage("child-never-polled");
    expect(tracker.hasActive()).toBe(true);
    tracker.noteTurnEnded();
    expect(tracker.hasActive()).toBe(false);
  });

  test("noteManagedKill clears targeted resumedRecipients on kill and all resumedRecipients on kill_all", () => {
    const tracker = new AntigravitySubagentTracker();
    tracker.noteSentMessage("child-1");
    tracker.noteSentMessage("child-2");
    tracker.noteSentMessage("child-3");
    expect(tracker.hasActive()).toBe(true);

    tracker.noteManagedKill({ Action: "kill", ConversationIds: ["child-1"] });
    expect(tracker.hasActive()).toBe(true);
    tracker.noteManagedKill({ Action: "kill", ConversationIds: ["child-2"] });
    expect(tracker.hasActive()).toBe(true);
    tracker.noteManagedKill({ Action: "kill", ConversationIds: ["child-3"] });
    expect(tracker.hasActive()).toBe(false);

    tracker.noteSentMessage("child-a");
    tracker.noteSentMessage("child-b");
    expect(tracker.hasActive()).toBe(true);
    tracker.noteManagedKill({ Action: "kill_all" });
    expect(tracker.hasActive()).toBe(false);
  });

  test("noteFailed also removes childToToolCall binding if a poll bound the child before seenRunning", () => {
    const childId = "child-bound-early";
    const links = linksFor([{ toolCallId: "call_bound", childId, prompt: "Bound" }]);
    const tracker = new AntigravitySubagentTracker();

    tracker.noteInvoked("call_bound");
    // Poll binds childId while still IDLE at stepCount 1 (seenRunning stays false, emitted stays null).
    tracker.reconcile([summaryRow({ conversationId: childId, status: "CASCADE_RUN_STATUS_IDLE", stepCount: 1 })], links, parentSession, { turnEnded: false });
    tracker.noteFailed("call_bound");
    expect(tracker.hasActive()).toBe(false);

    // A later send_message to childId should treat it as unbound (resumedRecipients), not silently drop it on a stale childToToolCall entry.
    tracker.noteSentMessage(childId);
    expect(tracker.hasActive()).toBe(true);
  });

  test("reconcile prunes unresolvable resumedRecipients after 2 polls and immediately on turnEnded", () => {
    const links = linksFor([]);
    const tracker = new AntigravitySubagentTracker();

    tracker.noteSentMessage("ghost-child");
    expect(tracker.hasActive()).toBe(true);
    tracker.reconcile([], links, parentSession, { turnEnded: false });
    expect(tracker.hasActive()).toBe(true);
    tracker.reconcile([], links, parentSession, { turnEnded: false });
    expect(tracker.hasActive()).toBe(false);

    tracker.noteSentMessage("ghost-at-turn-end");
    expect(tracker.hasActive()).toBe(true);
    tracker.reconcile([], links, parentSession, { turnEnded: true });
    expect(tracker.hasActive()).toBe(false);

    tracker.noteSentMessage("ghost-unreadable-db");
    expect(tracker.hasActive()).toBe(true);
    tracker.noteUnreadablePoll({ turnEnded: false });
    expect(tracker.hasActive()).toBe(true);
    tracker.noteUnreadablePoll({ turnEnded: false });
    expect(tracker.hasActive()).toBe(false);
  });
});
