import type { Device, DeviceConnection, ListedDevice, Person } from "./model.ts";
import { PERSON_WITHOUT_A_NAME, personGoesBy } from "./people.ts";
import { relativeTimeOf } from "./relative-time.ts";

const MIRADOR_DEVICE = "Mirador on ";

/** What a Mirador that joins another goes by there. */
export const miradorDeviceName = (machineName: string) => `${MIRADOR_DEVICE}${machineName}`;

/** Whether the device is a computer that runs Mirador itself, so it has agents to let in, unlike a phone or a browser. */
export const isMiradorDevice = (name: string) => name.startsWith(MIRADOR_DEVICE);

export const computerNameOf = (deviceName: string) => (isMiradorDevice(deviceName) ? deviceName.slice(MIRADOR_DEVICE.length) : deviceName);

type WaitingDevice<D extends Device> = D & { agentsAskedAt: number };

const waitsToBeLetIn = <D extends Device>(device: D): device is WaitingDevice<D> => isMiradorDevice(device.name) && !device.agentsLetIn && device.agentsAskedAt !== null;

/** The owner's computers whose agents were refused and wait to be let in, the longest waiting first. */
export const computersWhoseAgentsWait = <D extends Device>(devices: D[], ownerId: string) =>
  devices
    .filter(({ personId }) => personId === ownerId)
    .filter(waitsToBeLetIn)
    .toSorted((one, other) => one.agentsAskedAt - other.agentsAskedAt);

export const joinedOn = (at: number, locale?: string) => new Date(at).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });

const pagesOpen = (pages: number) => (pages === 0 ? "in the background" : pages === 1 ? "1 page open" : `${pages} pages open`);

/** "connected now, 2 pages open", or "last seen 3 hours ago". */
export const deviceStatus = ({ connection, lastSeenAt }: ListedDevice) =>
  connection ? `connected now, ${pagesOpen(connection.pages)}` : `last seen ${relativeTimeOf(lastSeenAt)}`;

/** "from 100.101.5.7 (someone@github)" */
export const connectedFrom = ({ fromAddress, tailscaleUser }: DeviceConnection) => `from ${fromAddress}${tailscaleUser ? ` (${tailscaleUser})` : ""}`;

/** The owner's devices connected now, besides the one looking; people's devices are shown with the people of rooms. */
export const ownersOtherConnectedDevices = (devices: ListedDevice[], thisDeviceId: string | null, ownerId: string) =>
  devices.filter(({ id, personId, connection }) => connection !== null && id !== thisDeviceId && personId === ownerId);

/** Connected devices first, as they joined, then the others by when they were last seen. */
export const connectedFirst = (devices: ListedDevice[]) =>
  devices.toSorted((one, other) => Number(other.connection !== null) - Number(one.connection !== null) || (one.connection === null ? other.lastSeenAt - one.lastSeenAt : 0));

/** What `mirador devices` lists: the devices that joined, and the people whose they are when not the owner's. */
export interface DevicesAndPeople {
  devices: ListedDevice[];
  people: Person[];
  ownerId: string;
}

/** "Dora, in rooms only" on a person's device; nothing on the owner's. */
export function whoseDevice({ personId }: ListedDevice, { people, ownerId }: Omit<DevicesAndPeople, "devices">) {
  if (personId === ownerId) return "";
  const person = people.find(({ id }) => id === personId);
  return `${personGoesBy(person, PERSON_WITHOUT_A_NAME)}, in rooms only`;
}
