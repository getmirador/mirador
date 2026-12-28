import { expect, test } from "bun:test";
import { gitIsInstalled } from "../host/git-environment.ts";

const foundAt = (path: string | null) => () => path;

test("on a Mac without the developer tools, Apple's stand-in for git counts as no git", () => {
  expect(gitIsInstalled({ platform: "darwin", which: foundAt("/usr/bin/git"), developerTools: () => false })).toBe(false);
  expect(gitIsInstalled({ platform: "darwin", which: foundAt("/usr/bin/git"), developerTools: () => true })).toBe(true);
});

test("a git of the user's own needs no developer tools, nor does another system's", () => {
  const developerTools = () => {
    throw new Error("looked for Apple's developer tools");
  };
  expect(gitIsInstalled({ platform: "darwin", which: foundAt("/opt/homebrew/bin/git"), developerTools })).toBe(true);
  expect(gitIsInstalled({ platform: "linux", which: foundAt("/usr/bin/git"), developerTools })).toBe(true);
  expect(gitIsInstalled({ platform: "darwin", which: foundAt(null), developerTools })).toBe(false);
});
