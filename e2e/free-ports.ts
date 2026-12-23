import { randomInt } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";

/**
 * Clear of the owner's own Mirador (4600 and its machine relays up to 4719), Android emulators (5554 up) and
 * mirador-mobile's e2e hosts (5800 up), and below the ports the system hands out on its own (32768 up on Linux, 49152
 * up on macOS), which the specs' fake servers take.
 */
export const E2E_PORT_RANGE = { lowest: 20_000, highest: 31_999 };

const canListen = (port: number, host: string) =>
  new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host }, () => server.close(() => resolve(true)));
  });

/** A host listens on 127.0.0.1, and on every network for the ports it serves the network on. */
const isFree = async (port: number) => (await canListen(port, "127.0.0.1")) && (await canListen(port, "0.0.0.0"));

/**
 * A host shows its other machines on relays from 20 ports above its own (shared/relay-ports.ts), and takes its own ports
 * again at every restart. So what the specs listen on starts each block of 40 ports, and the first 12 relays of any host
 * fall in the rest of a block, where they can't take the ports of a host that is restarting.
 */
const PORT_BLOCK = 40;
const LISTENED_ON_IN_BLOCK = 8;
const clearOfRelays = (first: number, count: number) => (first % PORT_BLOCK) + count <= LISTENED_ON_IN_BLOCK;

const consecutive = (first: number, count: number) => Array.from({ length: count }, (_, offset) => first + offset);

/**
 * The first of `count` consecutive ports that nothing listens on, from a random place in the range, so that hosts
 * starting at the same moment, in this run or another, rarely even try the same ones, and clear of every host's relays.
 */
export async function freePorts(count: number, { lowest, highest } = E2E_PORT_RANGE, attempts = 50): Promise<number> {
  const firsts = consecutive(lowest, highest - lowest - count + 2).filter((first) => clearOfRelays(first, count));
  for (let attempt = 0; firsts.length > 0 && attempt < attempts; attempt++) {
    const first = firsts[randomInt(firsts.length)]!;
    const free = await Promise.all(consecutive(first, count).map(isFree));
    if (free.every(Boolean)) return first;
  }
  throw new Error(`No ${count} free ports in a row between ${lowest} and ${highest}`);
}

const canBindUdp = (port: number, host: string) =>
  new Promise<boolean>((resolve) => {
    const socket = createSocket("udp4");
    socket.once("error", () => {
      try {
        socket.close();
      } catch {}
      resolve(false);
    });
    socket.bind(port, host, () => socket.close(() => resolve(true)));
  });

/** A UDP port in the range nothing has bound, for a peer-to-peer broker a spec starts: a free TCP port may not be one. */
export async function freeUdpPort({ lowest, highest } = E2E_PORT_RANGE, attempts = 50): Promise<number> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const port = randomInt(lowest, highest + 1);
    if ((await canBindUdp(port, "127.0.0.1")) && (await canBindUdp(port, "0.0.0.0"))) return port;
  }
  throw new Error(`No free UDP port between ${lowest} and ${highest}`);
}
