import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configuredSshCommand, sshCommandWithoutPrompts } from "../host/git-environment.ts";

const WINDOWS_SSH = "C:/Windows/System32/OpenSSH/ssh.exe";
const notConfigured = () => null;

describe("the ssh Mirador's own git runs", () => {
  test("is git's own choice where the owner made none, and never asks", () => {
    expect(sshCommandWithoutPrompts({}, notConfigured)).toBe("ssh -o BatchMode=yes");
  });

  test("is the one the owner's git config names, which reaches their keys, and never asks", () => {
    expect(sshCommandWithoutPrompts({}, () => WINDOWS_SSH)).toBe(`${WINDOWS_SSH} -o BatchMode=yes`);
    expect(sshCommandWithoutPrompts({}, () => "ssh -i ~/.ssh/work")).toBe("ssh -i ~/.ssh/work -o BatchMode=yes");
  });

  test("goes by git's order: GIT_SSH_COMMAND as it is, then the config, then GIT_SSH", () => {
    const env = { GIT_SSH_COMMAND: "ssh -v", GIT_SSH: "/opt/it's here/ssh" };
    expect(sshCommandWithoutPrompts(env, () => WINDOWS_SSH)).toBe("ssh -v");
    expect(sshCommandWithoutPrompts({ GIT_SSH: env.GIT_SSH }, () => WINDOWS_SSH)).toBe(`${WINDOWS_SSH} -o BatchMode=yes`);
    expect(sshCommandWithoutPrompts({ GIT_SSH: env.GIT_SSH }, notConfigured)).toBe("'/opt/it'\\''s here/ssh' -o BatchMode=yes");
  });

  test("gets PuTTY's own option when it is plink, which knows no -o", () => {
    expect(sshCommandWithoutPrompts({ GIT_SSH: "C:\\Program Files\\PuTTY\\plink.exe" }, notConfigured)).toBe("'C:\\Program Files\\PuTTY\\plink.exe' -batch");
    expect(sshCommandWithoutPrompts({}, () => '"C:/Program Files/TortoiseGit/bin/TortoisePlink.exe"')).toBe('"C:/Program Files/TortoiseGit/bin/TortoisePlink.exe" -batch');
    expect(sshCommandWithoutPrompts({}, () => "ssh -i ~/.ssh/uplink")).toBe("ssh -i ~/.ssh/uplink -o BatchMode=yes");
  });
});

describe("the ssh command in git's config", () => {
  const root = mkdtempSync(join(tmpdir(), "git-ssh-command-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const configNaming = (name: string, sshCommand: string | null) => {
    const file = join(root, name);
    writeFileSync(file, sshCommand === null ? "" : `[core]\n\tsshCommand = ${sshCommand}\n`);
    return file;
  };
  const environmentWith = (global: string | null, system: string | null) => {
    const { GIT_CONFIG_NOSYSTEM: _, ...env } = process.env;
    return { ...env, GIT_CONFIG_GLOBAL: configNaming("global", global), GIT_CONFIG_SYSTEM: configNaming("system", system) };
  };
  const repository = join(root, "repository");
  mkdirSync(repository);
  Bun.spawnSync(["git", "init", "--quiet", repository]);

  test("is the owner's before the computer's, and none where neither names one", () => {
    expect(configuredSshCommand(environmentWith("owners-ssh -i key", "computers-ssh"), repository)).toBe("owners-ssh -i key");
    expect(configuredSshCommand(environmentWith(null, "computers-ssh"), repository)).toBe("computers-ssh");
    expect(configuredSshCommand(environmentWith(null, null), repository)).toBeNull();
  });

  test("is never the one a repository names, which a sandboxed agent may have written", () => {
    Bun.spawnSync(["git", "-C", repository, "config", "core.sshCommand", "planted-ssh"]);
    expect(configuredSshCommand(environmentWith("owners-ssh", null), repository)).toBe("owners-ssh");
    expect(configuredSshCommand(environmentWith(null, null), repository)).toBeNull();
  });
});
