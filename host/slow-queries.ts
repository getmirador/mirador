import type { Database, Statement } from "bun:sqlite";
import { callersOfAsker } from "./call-sites.ts";

/** The host answers nothing while a query runs on its thread, so one this slow froze every page, phone and agent it serves. */
export const SLOW_QUERY_MS = 200;

const TIMED_METHODS = new Set<PropertyKey>(["all", "get", "run", "values"]);
const CALLERS_SHOWN = 3;
const SQL_SHOWN = 200;

interface SlowQueryWatch {
  log: (line: string) => void;
  slowMs?: number;
  now?: () => number;
}

/**
 * Logs each query of the database that takes `slowMs` or longer: how long it took, the code that asked, and the start of
 * its SQL. Never the values bound to it, which can be secrets.
 */
export function logSlowQueries(db: Database, { log, slowMs = SLOW_QUERY_MS, now = () => performance.now() }: SlowQueryWatch) {
  const query = db.query.bind(db);
  db.query = ((sql: string) => timed(query(sql), sql, { log, slowMs, now })) as Database["query"];
}

function timed(statement: Statement, sql: string, { log, slowMs, now }: Required<SlowQueryWatch>): Statement {
  return new Proxy(statement, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key === "iterate") return (...args: unknown[]) => timedRows(value.apply(target, args), sql, { log, slowMs, now });
      if (!TIMED_METHODS.has(key)) return value.bind(target);
      return (...args: unknown[]) => {
        const started = now();
        try {
          return value.apply(target, args);
        } finally {
          const took = now() - started;
          if (took >= slowMs) log(slowQueryLine(took, callersOfAsker(CALLERS_SHOWN), sql));
        }
      };
    },
  });
}

/** Rows read one at a time: only the time SQLite takes for each counts, not what the reader does between them. */
function* timedRows(rows: IterableIterator<unknown>, sql: string, { log, slowMs, now }: Required<SlowQueryWatch>) {
  let took = 0;
  const nextRow = () => {
    const started = now();
    try {
      return rows.next();
    } finally {
      took += now() - started;
    }
  };
  try {
    for (let row = nextRow(); !row.done; row = nextRow()) yield row.value;
  } finally {
    rows.return?.();
    if (took >= slowMs) log(slowQueryLine(took, callersOfAsker(CALLERS_SHOWN), sql));
  }
}

const slowQueryLine = (took: number, callers: string, sql: string) => `slow store query, ${Math.round(took)} ms, from ${callers}: ${sql.replace(/\s+/g, " ").trim().slice(0, SQL_SHOWN)}`;
