import { describe, expect, test } from "bun:test";
import { Hub, socketData, type BrowserSocket, type SocketData } from "../host/hub.ts";
import { computerNameOf, computersWhoseAgentsWait, connectedFirst, connectedFrom, deviceStatus, miradorDeviceName, ownersOtherConnectedDevices, whoseDevice } from "../shared/devices.ts";
import type { ClientAddress, DeviceConnection, ListedDevice } from "../shared/model.ts";
import { connectedDevicesLabel } from "../web/connected-devices.ts";

const phoneAddress: ClientAddress = { fromAddress: "100.101.5.7", tailscaleUser: "someone@github" };
const laptopAddress: ClientAddress = { fromAddress: "192.168.1.23", tailscaleUser: null };

function connect(hub: Hub, role: SocketData["role"], deviceId: string | null, from: ClientAddress = laptopAddress) {
  const socket = { data: socketData(role, { deviceId, personId: "owner", isOwner: true }, "", from), send: () => {} } as unknown as BrowserSocket;
  hub.add(socket);
  return socket;
}

describe("Hub.deviceConnections", () => {
  test("counts each joined device's pages, and a device whose app only listens is connected with none", () => {
    const hub = new Hub();
    connect(hub, "page", null);
    connect(hub, "notifier", null);
    connect(hub, "page", "laptop");
    connect(hub, "page", "laptop");
    connect(hub, "notifier", "phone", phoneAddress);
    expect(Object.fromEntries(hub.deviceConnections())).toEqual({
      laptop: { ...laptopAddress, pages: 2 },
      phone: { ...phoneAddress, pages: 0 },
    });
  });

  test("a device is no longer connected once its last socket closes, and its latest connection says where it is", () => {
    const hub = new Hub();
    const atHome = connect(hub, "page", "laptop");
    const elsewhere = connect(hub, "page", "laptop", phoneAddress);
    expect(hub.deviceConnections().get("laptop")).toEqual({ ...phoneAddress, pages: 2 });
    hub.remove(elsewhere);
    hub.remove(atHome);
    expect(hub.deviceConnections().size).toBe(0);
  });
});

describe("device wording", () => {
  const device = (id: string, connection: DeviceConnection | null): ListedDevice => ({ id, name: id, personId: "owner", joinedAt: 0, lastSeenAt: Date.now() - 3 * 3_600_000, agentsLetIn: false, agentsAskedAt: null, connection });

  test("a connected device says how many pages it has open, or that it listens in the background; another when it was last seen", () => {
    expect(deviceStatus(device("a", { ...laptopAddress, pages: 1 }))).toBe("connected now, 1 page open");
    expect(deviceStatus(device("a", { ...laptopAddress, pages: 2 }))).toBe("connected now, 2 pages open");
    expect(deviceStatus(device("a", { ...phoneAddress, pages: 0 }))).toBe("connected now, in the background");
    expect(deviceStatus(device("a", null))).toBe("last seen 3 hours ago");
  });

  test("where it connects from names the Tailscale login when there is one", () => {
    expect(connectedFrom({ ...phoneAddress, pages: 1 })).toBe("from 100.101.5.7 (someone@github)");
    expect(connectedFrom({ ...laptopAddress, pages: 1 })).toBe("from 192.168.1.23");
  });

  test("the devices connected come first, as they joined, then the one seen last", () => {
    const away = (id: string, lastSeenAt: number) => ({ ...device(id, null), lastSeenAt });
    const devices = [away("long gone", 1), device("phone", { ...phoneAddress, pages: 1 }), away("just left", 9), device("laptop", { ...laptopAddress, pages: 1 })];
    expect(connectedFirst(devices).map(({ id }) => id)).toEqual(["phone", "laptop", "just left", "long gone"]);
  });

  test("the sidebar counts the owner's connected devices besides the one looking, never a person's, and says other on a device that is one of them", () => {
    const personsMirador = { ...device("persons-mirador", { ...laptopAddress, pages: 1 }), personId: "dora" };
    const devices = [device("phone", { ...phoneAddress, pages: 1 }), device("laptop", { ...laptopAddress, pages: 1 }), device("tablet", null), personsMirador];
    expect(ownersOtherConnectedDevices(devices, null, "owner").map(({ id }) => id)).toEqual(["phone", "laptop"]);
    expect(ownersOtherConnectedDevices(devices, "phone", "owner").map(({ id }) => id)).toEqual(["laptop"]);
    expect(connectedDevicesLabel(2, false)).toBe("2 devices connected");
    expect(connectedDevicesLabel(1, true)).toBe("1 other device connected");
  });
});

describe("computers whose agents wait to be let in", () => {
  const computer = (id: string, agentsAskedAt: number | null, fields: Partial<ListedDevice> = {}): ListedDevice => ({
    id,
    name: miradorDeviceName(id),
    personId: "owner",
    joinedAt: 0,
    lastSeenAt: 0,
    agentsLetIn: false,
    agentsAskedAt,
    connection: null,
    ...fields,
  });

  test("are the owner's own that run Mirador, were refused and aren't let in, the longest waiting first", () => {
    const devices = [
      computer("later", 20),
      computer("never asked", null),
      computer("let in", 5, { agentsLetIn: true }),
      computer("phone", 5, { name: "Phone" }),
      computer("a person's", 5, { personId: "dora" }),
      computer("earlier", 10),
    ];
    expect(computersWhoseAgentsWait(devices, "owner").map(({ id }) => id)).toEqual(["earlier", "later"]);
  });

  test("go by their names without the Mirador on before them", () => {
    expect(computerNameOf(miradorDeviceName("GamerStation"))).toBe("GamerStation");
    expect(computerNameOf("Phone")).toBe("Phone");
  });
});

describe("whose device mirador devices says it is", () => {
  const device = (personId: string): ListedDevice => ({ id: personId, name: personId, personId, joinedAt: 0, lastSeenAt: 0, agentsLetIn: false, agentsAskedAt: null, connection: null });
  const people = [
    { id: "owner", name: "Ann", color: null, number: 1001 },
    { id: "dora", name: "Dora", color: null, number: 1002 },
    { id: "nameless", name: "", color: null, number: 4821 },
  ];

  test("a person's device names the person, the owner's nothing", () => {
    expect(whoseDevice(device("owner"), { people, ownerId: "owner" })).toBe("");
    expect(whoseDevice(device("dora"), { people, ownerId: "owner" })).toBe("Dora, in rooms only");
    expect(whoseDevice(device("nameless"), { people, ownerId: "owner" })).toBe("Someone without a name 4821, in rooms only");
    expect(whoseDevice(device("gone"), { people, ownerId: "owner" })).toBe("Someone without a name, in rooms only");
  });
});
