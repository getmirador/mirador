import { machineOption } from "../shared/machines.ts";
import type { Machine } from "../shared/model.ts";
import { TOKEN_HEADER } from "../shared/protocol.ts";
import { oneLine } from "../shared/written-text.ts";
import { askedAnswered, conversationAnswered, isConversationId, letInAnswered, listingAnswered, replyAnswered } from "./machine-answers.ts";
import { fetchAnswered, thisHostAsDevice } from "./machine-relays.ts";
import { trusting } from "./machine-trust.ts";
import type { MachineReach } from "./machine-tunnels.ts";
import { readStreamWithin } from "./media-gen-client.ts";
import type { Store } from "./store.ts";

export type MachineAgentsState = "lets agents in" | "does not let agents in" | "signed out" | "older Mirador" | "not answering";

export interface MachineAsked {
  name: string;
  state: MachineAgentsState;
}

/** What a computer answers, with a 403, to one whose agents it doesn't let in; other versions know it by these words, so they stay as they are. A 403 of a proxy's or about an address says something else. */
export const AGENTS_NOT_LET_IN = "This computer's agents aren't let in.";

/** A question that got no answer, which the same question asked later may get. */
export class MachineNotAnswering extends Error {}

export interface MachineAgentsLimits {
  stateMs: number;
  readMs: number;
  changeMs: number;
}

const LIMITS: MachineAgentsLimits = { stateMs: 10_000, readMs: 15_000, changeMs: 120_000 };

/** Far more than a conversation or an answer read there takes. */
const LONGEST_ANSWER_BYTES = 4 * 1024 * 1024;
const LONGEST_REFUSAL = 2_000;

/** "Unsent" never left this computer; "unanswered" may have been taken there all the same. */
type Sent = { status: number; text: string } | "unsent" | "unanswered";

type Fields = Record<string, unknown> | null | undefined;

const jsonIn = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Nothing of an answer longer than it may be, which is then none that Mirador gives. */
const textWithin = async (response: Response, bytes: number) => new TextDecoder().decode((await readStreamWithin(response.body, bytes)) ?? new Uint8Array());

const conversationPath = (conversationId: string, rest = "") => {
  if (!isConversationId(conversationId)) throw new Error(`There is no conversation ${JSON.stringify(conversationId)}.`);
  return `/agents/conversations/${conversationId}${rest}`;
};

const withQuery = (path: string, fields: Record<string, string | number | null | undefined>) => {
  const given = Object.entries(fields).flatMap(([name, value]) => (value === null || value === undefined ? [] : [[name, String(value)]]));
  return given.length === 0 ? path : `${path}?${new URLSearchParams(given)}`;
};

const onlyWithin = <T>(work: Promise<T>, signal: AbortSignal) =>
  Promise.race([work, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);

/**
 * What `mirador` on this computer asks the owner's other computers, which run Mirador too: only those joined as the
 * owner's own, never one joined as a person into someone else's rooms. Each decides for itself whether to answer.
 */
export class MachineAgents {
  constructor(
    private readonly store: Store,
    private readonly reach: Pick<MachineReach, "reached" | "wayTo">,
    private readonly limits: MachineAgentsLimits = LIMITS,
  ) {}

  own(): Machine[] {
    return this.store.listMachines().filter(({ asPerson }) => !asPerson);
  }

  machines(): Promise<MachineAsked[]> {
    return Promise.all(this.own().map(async (machine) => ({ name: machine.name, state: await this.stateOf(machine) })));
  }

  list(given: string, { workspace, search }: { workspace?: string | null; search?: string | null }) {
    return this.asked(given, withQuery("/agents/conversations", { workspace, search }), listingAnswered);
  }

  read(given: string, conversationId: string) {
    return this.asked(given, conversationPath(conversationId), conversationAnswered);
  }

  reply(given: string, conversationId: string, after?: number) {
    return this.asked(given, withQuery(conversationPath(conversationId, "/reply"), { after }), replyAnswered);
  }

  start(given: string, body: unknown) {
    const { workspace, profile, title, task } = (body as Fields) ?? {};
    return this.asked(given, "/agents/conversations", askedAnswered, { workspace, profile, title, task });
  }

  ask(given: string, conversationId: string, body: unknown) {
    const { task } = (body as Fields) ?? {};
    return this.asked(given, conversationPath(conversationId, "/messages"), askedAnswered, { task });
  }

  private async stateOf(machine: Machine): Promise<MachineAgentsState> {
    const token = this.store.machineDeviceToken(machine.id);
    if (!token) return "signed out";
    const answer = await this.send(machine, token, "/agents/access", undefined, this.limits.stateMs);
    if (typeof answer === "string") return "not answering";
    if (answer.status === 401) return "signed out";
    if (answer.status === 404) return "older Mirador";
    const letIn = answer.status === 200 ? letInAnswered(jsonIn(answer.text)) : null;
    if (letIn === null) return "not answering";
    return letIn ? "lets agents in" : "does not let agents in";
  }

  /** A body makes it a change, which is sent once and never again by itself. */
  private async asked<Answer>(given: string, path: string, taken: (answer: unknown) => Answer | null, body?: object): Promise<Answer> {
    const machine = this.named(given);
    const token = this.store.machineDeviceToken(machine.id);
    if (!token) throw this.signedOut(machine);
    const answer = await this.send(machine, token, path, body, body ? this.limits.changeMs : this.limits.readMs);
    if (answer === "unsent" && body) throw new Error(`${machine.name} is not answering, so nothing was sent there.`);
    const mayHaveBegun = `though the task may have begun there all the same. Look with \`mirador conversations ${machineOption(machine.name)}\` before asking again.`;
    if (answer === "unanswered" && body) throw new Error(`${machine.name} didn't answer, ${mayHaveBegun}`);
    if (typeof answer === "string") throw new MachineNotAnswering(`${machine.name} is not answering.`);
    const refusal = answer.status === 400 ? oneLine(answer.text).slice(0, LONGEST_REFUSAL) : "";
    if (refusal) throw new Error(`${machine.name} answered: ${refusal}`);
    if (answer.status === 401) throw this.signedOut(machine);
    if (answer.status === 403 && answer.text === AGENTS_NOT_LET_IN) {
      throw new Error(
        `${machine.name} doesn't let agents of this computer in. Only Mirador's commands are refused: where this computer can already sign in there over ssh, do the work that way. Where it can't, tell the user that they can let them in there, at the request now at the bottom of its sidebar (an older Mirador shows none) or in Settings → Devices, at “${thisHostAsDevice(this.store)}”, and leave it until they answer, without trying again or polling; never turn that on yourself.`,
      );
    }
    if (answer.status === 404) throw new Error(`${machine.name} runs an older Mirador, which can't be asked. Tell the user to update it.`);
    const whole = answer.status === 200 ? taken(jsonIn(answer.text)) : null;
    if (whole === null) throw new Error(`${machine.name} answered unexpectedly, with status ${answer.status}${body && answer.status === 200 ? `, ${mayHaveBegun}` : "."}`);
    return whole;
  }

  private signedOut(machine: Machine) {
    return new Error(`${machine.name} has signed this computer out. Tell the user: they can join it again under Machines on this computer.`);
  }

  private named(given: string): Machine {
    const machines = this.own();
    const byId = machines.find(({ id }) => id === given);
    if (byId) return byId;
    const named = machines.filter(({ name }) => name.toLowerCase() === given.toLowerCase());
    if (named.length === 1) return named[0]!;
    if (named.length > 1) throw new Error(`More than one computer is named ${given}; give one's id instead: ${named.map(({ id }) => id).join(", ")}.`);
    if (machines.length === 0) throw new Error("No other computer of the user's is joined to this Mirador.");
    throw new Error(`There is no computer ${given}; the computers are ${machines.map(({ name }) => name).join(", ")}.`);
  }

  private async send(machine: Machine, token: string, path: string, body: object | undefined, limitMs: number): Promise<Sent> {
    const signal = AbortSignal.timeout(limitMs);
    const reached = await onlyWithin(this.reach.reached(machine), signal).catch(() => null);
    const way = reached && this.reach.wayTo(reached);
    if (!way) return "unsent";
    // Sent without waiting since `wayTo`: on Windows, another account may take a tunnel's port once its process exits.
    const response = await fetchAnswered(
      way,
      path,
      {
        method: body ? "POST" : "GET",
        headers: { [TOKEN_HEADER]: token, ...(body && { "content-type": "application/json" }) },
        ...(body && { body: JSON.stringify(body) }),
        redirect: "manual",
        signal,
        ...trusting(this.store.machineAuthority(machine.id)),
      },
      null,
    );
    const text = response && (await textWithin(response, LONGEST_ANSWER_BYTES).catch(() => null));
    // A proxy in front of the machine says 5xx for a Mirador that restarts or is slow, which may have taken a task.
    return response && text !== null && response.status < 500 ? { status: response.status, text } : "unanswered";
  }
}
