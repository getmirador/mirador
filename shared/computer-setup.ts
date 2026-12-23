import type { HostProblem } from "./host-problems.ts";

/** The name cua-driver's app goes by on macOS, in System Settings and in what macOS asks. */
export const MAC_DRIVER_APP = "Mirador Computer Control";

/** The download of cua-driver, the program that sees and works the desktop for agents. */
export type DriverStatus =
  | { state: "unsupported" }
  | { state: "not-installed" }
  | { state: "installing"; done: number; total: number }
  | { state: "installed"; version: string }
  | { state: "failed"; problem: HostProblem };

/** What macOS lets the driver do, which only the user can give it, in System Settings. */
export interface ComputerGrants {
  accessibility: boolean;
  screenRecording: boolean;
}

/** How far this computer is set up for agents to control it. */
export interface ComputerStatus {
  driver: DriverStatus;
  /** How much setting it up downloads; 0 where the driver has no version for this system. */
  downloadBytes: number;
  system: "macos" | "windows" | "linux";
  /** Whether you let agents control this computer; it takes the driver too. */
  on: boolean;
  /** Null on other systems, and on macOS until the driver was asked. */
  grants: ComputerGrants | null;
  /** From macOS 27 on the user adds the driver to the lists of apps by hand, as nothing puts it there. */
  grantsAddedByHand: boolean;
  /** Where the macOS app to add to System Settings sits on disk; null elsewhere or until installed. */
  driverAppPath: string | null;
  /** Why the driver couldn't reach the desktop when it was last tried. */
  problem: HostProblem | null;
}

/** What your own pages ask of the host about it; the answer is a new status. */
export type ComputerSetupRequest =
  | { type: "computer.set-up" }
  | { type: "computer.cancel" }
  | { type: "computer.switch"; on: boolean }
  | { type: "computer.remove" }
  | { type: "computer.check" }
  /** Opens System Settings on the host's screen, at the list the permission is given in. */
  | { type: "computer.show-grant"; grant: keyof ComputerGrants }
  /** Shows the driver's app in the host's Finder, to be added to such a list. */
  | { type: "computer.show-driver" };

export const isEveryGrantGiven = (grants: ComputerGrants) => grants.accessibility && grants.screenRecording;
