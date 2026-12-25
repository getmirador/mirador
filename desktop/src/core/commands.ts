export interface CommandResult {
  exitCode: number;
  output: string;
}

export type CommandRunner = (argv: string[]) => Promise<CommandResult>;

/**
 * With Bun.spawn rather than node:child_process: Bun 1.4.5 loses the end of the first program that execFile starts in an
 * isolated test file, which every file of a parallel run is, so its promise never settles.
 */
export const runCommand: CommandRunner = async (argv) => {
  const child = Bun.spawn(argv, { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, output: `${stdout}${stderr}`.trim() };
};
