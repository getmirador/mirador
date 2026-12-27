/** Runs `work` as on a computer without git. An empty PATH would not do: Bun then looks in a default one. */
export async function withoutGit<T>(work: () => Promise<T>): Promise<T> {
  const path = process.env.PATH;
  process.env.PATH = "/no-such-folder";
  try {
    return await work();
  } finally {
    process.env.PATH = path;
  }
}
