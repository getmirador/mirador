import { Store } from "../host/store.ts";

/** Run with bun: gives a host's database a computer of the owner's that it joined, at an address nothing answers. */
const [databasePath, name] = process.argv.slice(2);
const store = new Store(databasePath!);
const id = crypto.randomUUID();
store.insertMachine({ id, name: name!, origin: "https://elsewhere.invalid:4600", createdAt: Date.now() });
store.setMachineDeviceToken(id, "no-such-token");
store.close();
