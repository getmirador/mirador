import { describe, expect, test } from "bun:test";
import { nextCronFire } from "../shared/cron.ts";

const at = (...parts: [number, number, number, number, number, number?]) => new Date(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5] ?? 0);

describe("nextCronFire", () => {
  test("takes the next minute the expression names, never the minute it is asked at", () => {
    expect(nextCronFire("*/3 * * * *", at(2026, 12, 22, 12, 14, 30))).toEqual(at(2026, 12, 22, 12, 15));
    expect(nextCronFire("*/3 * * * *", at(2026, 12, 22, 12, 15))).toEqual(at(2026, 12, 22, 12, 18));
    expect(nextCronFire("30 14 * * *", at(2026, 12, 22, 14, 29, 59))).toEqual(at(2026, 12, 22, 14, 30));
    expect(nextCronFire("30 14 * * *", at(2026, 12, 22, 14, 30))).toEqual(at(2026, 12, 23, 14, 30));
  });

  test("reads lists, ranges and steps in every field", () => {
    expect(nextCronFire("0,45 9-17/4 * * *", at(2026, 12, 22, 9, 10))).toEqual(at(2026, 12, 22, 9, 45));
    expect(nextCronFire("0,45 9-17/4 * * *", at(2026, 12, 22, 9, 46))).toEqual(at(2026, 12, 22, 13, 0));
    expect(nextCronFire("0 0 1 */6 *", at(2026, 12, 22, 0, 0))).toEqual(at(2027, 1, 1, 0, 0));
  });

  test("goes over month and year ends", () => {
    expect(nextCronFire("0 0 * * *", at(2026, 12, 31, 23, 59))).toEqual(at(2027, 1, 1, 0, 0));
    expect(nextCronFire("0 12 29 2 *", at(2027, 12, 31, 0, 0))).toEqual(at(2028, 2, 29, 12, 0));
  });

  test("lets a restricted day of month or a restricted day of week match, as cron does, and either Sunday", () => {
    // 2026-12-22 is a Tuesday: the 25th (Friday) comes before the next Monday.
    expect(nextCronFire("0 8 25 * 1", at(2026, 12, 22, 9, 0))).toEqual(at(2026, 12, 25, 8, 0));
    expect(nextCronFire("0 8 * * 1", at(2026, 12, 22, 9, 0))).toEqual(at(2026, 12, 28, 8, 0));
    expect(nextCronFire("0 8 * * 0", at(2026, 12, 22, 9, 0))).toEqual(at(2026, 12, 27, 8, 0));
    expect(nextCronFire("0 8 * * 7", at(2026, 12, 22, 9, 0))).toEqual(at(2026, 12, 27, 8, 0));
  });

  test("names nothing for what is no cron expression of numbers, or never comes", () => {
    for (const expression of ["", "every minute", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "*/0 * * * *", "5-2 * * * *", "a * * * *", "1/2/3 * * * *", "@daily"]) {
      expect(nextCronFire(expression, at(2026, 12, 22, 9, 0)), expression).toBeNull();
    }
    expect(nextCronFire("0 0 31 2 *", at(2026, 12, 22, 9, 0))).toBeNull();
  });
});

describe("nextCronFire in a time zone of its own", () => {
  const utc = (iso: string) => new Date(iso);

  test("reads the expression on that zone's clock, as Claude Code in a sandbox or under a profile's TZ does", () => {
    expect(nextCronFire("17 9 2 2 *", utc("2027-01-01T10:00:00Z"), "UTC")).toEqual(utc("2027-02-02T09:17:00Z"));
    expect(nextCronFire("17 9 2 2 *", utc("2027-01-01T10:00:00Z"), "Asia/Tokyo")).toEqual(utc("2027-02-02T00:17:00Z"));
    expect(nextCronFire("0 15 * * *", utc("2027-01-01T10:00:00Z"), "America/New_York")).toEqual(utc("2027-01-01T20:00:00Z"));
  });

  test("takes the zone's own day: a minute past midnight there is still the day before in UTC", () => {
    expect(nextCronFire("1 0 * * *", utc("2027-01-01T10:00:00Z"), "Europe/Budapest")).toEqual(utc("2027-01-01T23:01:00Z"));
  });

  test("follows the zone over a clock change", () => {
    // Budapest goes from UTC+1 to UTC+2 on 2027-03-28.
    expect(nextCronFire("0 12 28 3 *", utc("2027-03-01T00:00:00Z"), "Europe/Budapest")).toEqual(utc("2027-03-28T10:00:00Z"));
    expect(nextCronFire("0 12 27 3 *", utc("2027-03-01T00:00:00Z"), "Europe/Budapest")).toEqual(utc("2027-03-27T11:00:00Z"));
  });

  test("reads a name that is no zone as this computer's zone", () => {
    const after = new Date(2027, 0, 1, 10, 0);
    expect(nextCronFire("30 14 * * *", after, "Not/AZone")).toEqual(nextCronFire("30 14 * * *", after));
  });
});
