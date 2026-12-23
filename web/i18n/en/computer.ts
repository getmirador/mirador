import { MAC_DRIVER_APP, type ComputerGrants } from "../../../shared/computer-setup.ts";

export const computer = {
  title: "Computer control",
  intro:
    "Experimental — still evolving and may have rough edges. Agents see the apps open on this computer, and click and type in them in the background. They ask you once per app in each conversation. Agents working in a sandbox or a room don't get this.",
  unsupported: "There is no version of cua-driver for this system, so agents can't control this computer.",
  setUp: (megabytes: string) => `Set up (downloads ${megabytes} MB)`,
  tryAgain: "Try again",
  about: "Downloads cua-driver, an open source program. It sends no usage data and doesn't update by itself.",
  settingUp: "Setting up computer control",
  downloading: (done: string, total: string) => `Downloading: ${done} of ${total} MB`,
  cancel: "Cancel",
  grantsTitle: "Permissions in macOS",
  grants: { accessibility: "Accessibility", screenRecording: "Screen recording" } satisfies Record<keyof ComputerGrants, string>,
  grantsNewMac: {
    accessibility: "System & App Protection Override",
    screenRecording: "Screen & System Audio Recording",
  } satisfies Record<keyof ComputerGrants, string>,
  grantsFor: { accessibility: "to click and type", screenRecording: "to see the windows" } satisfies Record<keyof ComputerGrants, string>,
  given: "Allowed",
  missing: "Missing",
  openSystemSettings: "Open in System Settings",
  openSystemSettingsFor: (grant: string) => `Open ${grant} in System Settings`,
  addByHand: `macOS doesn't ask by itself, so you add ${MAC_DRIVER_APP} to both lists below.`,
  copyPath: "Copy path",
  showDriver: "Show in Finder",
  pickDriverHint: `In macOS's file chooser, press ⌘⇧G and paste the path, or drag ${MAC_DRIVER_APP} in from Finder.`,
  grantSteps: {
    accessibility: [
      `Open it above, click + (then “Choose App…” if a menu opens), and pick ${MAC_DRIVER_APP}.`,
      "Pick “Choose Apps” to let macOS limit it to specific apps (“Ask First” or “Always”), or “Override System Protections” (confirming through “Allow System & App Protection Override”) to let it control any app you allow in Mirador.",
    ],
    screenRecording: [
      "Open it above and click + under the upper list (“Screen & System Audio Recording” — not “System Audio Recording Only” below it).",
      `Pick ${MAC_DRIVER_APP} and make sure its switch is on.`,
    ],
  } satisfies Record<keyof ComputerGrants, string[]>,
  firstLookPrompt: `The first time an agent looks at a window, macOS asks once to let ${MAC_DRIVER_APP} bypass the private window picker and access your screen — click “Allow”.`,
  turnOnDriver: `Open the list with the button above and turn on ${MAC_DRIVER_APP}. If it isn't in the list, add it with +.`,
  movesOn: "This page moves on by itself once both are allowed.",
  allow: "Agents may control this computer",
  states: { ready: "Ready", checking: "Checking…", off: "Off", problem: "Doesn't work" },
  caution:
    "Asking you guards against mistakes. It isn't a security boundary: while this is set up, an agent that runs outside a sandbox can also reach it from its shell without Mirador asking you.",
  remove: "Remove",
  confirmRemove: "Remove?",
  confirmRemoveHint: "Click again to remove it",
  removeHint: "Deletes the downloaded program.",
  removeHintMac: "Deletes the downloaded program. What you allowed it in macOS you can take back in System Settings.",
  card: {
    control: (app: string) => `Control ${app}`,
    controlHint: "The agent sees the app's windows, and clicks and types in them in the background. You can go on working in other apps.",
    reach: {
      terminal: "This is a terminal, so the agent can run any command in it.",
      browser: "This is a browser, so the agent can use the sites you are signed in to.",
    },
    foreground: (app: string) => `Bring ${app} to the front`,
    foregroundHint: "This doesn't work in the background. The agent uses your mouse and keyboard, and the app comes to the front.",
    options: {
      conversation: "Allow in this conversation",
      turn: "Allow until this turn ends",
      once: "Allow once",
      deny: "Deny",
    },
  },
  yolo: "Computer YOLO",
};
