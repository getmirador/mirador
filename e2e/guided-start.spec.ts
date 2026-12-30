import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { openProfiles, openSettings, primaryModifier, reloadFromRestartedHost, sendMessage, signIn } from "./helpers.ts";
import { bunProgramPath, pathOf, programOnPath, programOnRegistryPath, scratchPath, TestHost, writeBunProgram } from "./test-host.ts";

const onWindows = process.platform === "win32";
const systemFolders = onWindows ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"];
const PASTED_CODE = "4/pasted-code-of-the-test";
const FREE_MODEL = "opencode/deepseek-v4.1-flash-free";
const DEVICE_PAGE = "https://github.com/login/device";

type Vendor = "copilot" | "agy";

/** A newcomer's computer: a host with a home and a PATH of its own, and stand-ins for the vendors' programs and installer. */
function newComputer() {
  const scratch = scratchPath("guided-start");
  const at = (name: string) => join(scratch, name);
  const home = at("home");
  const programs = at("programs");
  const environmentOf = (vendor: Vendor) => ({
    FAKE_ACP_SIGNED_IN_FILE: at(`${vendor}-signed-in`),
    FAKE_ACP_PROMPTS: at(`${vendor}-prompts`),
    FAKE_VENDOR_APPROVED_FILE: at(`${vendor}-approved`),
    FAKE_VENDOR_PID_FILE: at(`${vendor}-sign-in-pid`),
    FAKE_VENDOR_PASTED_CODE: PASTED_CODE,
  });
  const writeVendor = (directory: string, vendor: Vendor) => writeBunProgram(directory, vendor, join(import.meta.dirname, "fake-vendor.ts"), environmentOf(vendor));
  writeVendor(at("downloads"), "copilot");
  writeBunProgram(scratch, "install-copilot", join(import.meta.dirname, "fake-installer.ts"), {
    FAKE_INSTALLER_PROGRAM: bunProgramPath(at("downloads"), "copilot"),
    FAKE_INSTALLER_TARGET: bunProgramPath(programs, "copilot"),
    FAKE_INSTALLER_FAILS_WHILE: at("download-fails"),
    FAKE_INSTALLER_HELD_BY: at("download-held"),
  });
  mkdirSync(home, { recursive: true });
  mkdirSync(programs, { recursive: true });
  const host = new TestHost({
    withoutProfiles: true,
    environment: {
      HOME: home,
      ...(onWindows && { USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local") }),
      ...pathOf([programs, dirname(programOnPath("bun")), ...systemFolders]),
      MIRADOR_COPILOT_INSTALLER: bunProgramPath(scratch, "install-copilot"),
    },
  });
  return {
    host,
    home,
    install: (vendor: Vendor) => writeVendor(programs, vendor),
    installOpencode: ({ freeModel }: { freeModel: boolean }) =>
      writeBunProgram(programs, "opencode", join(import.meta.dirname, "fake-acp-agent.ts"), { FAKE_ACP_PROMPTS: at("opencode-prompts"), FAKE_ACP_MODES: "1", FAKE_ACP_MODELS: "1", ...(freeModel && { FAKE_ACP_EXTRA_MODEL: FREE_MODEL }) }),
    markSignedIn: (vendor: Vendor) => writeFileSync(environmentOf(vendor).FAKE_ACP_SIGNED_IN_FILE, ""),
    approveDevice: () => writeFileSync(environmentOf("copilot").FAKE_VENDOR_APPROVED_FILE, ""),
    signInPid: (vendor: Vendor) => Number(readFileSync(environmentOf(vendor).FAKE_VENDOR_PID_FILE, "utf8")),
    holdDownload: () => writeFileSync(at("download-held"), ""),
    releaseDownload: () => rmSync(at("download-held")),
    drawDownloaded: (percentage: string) => writeFileSync(at("download-held"), percentage),
    breakDownload: () => writeFileSync(at("download-fails"), ""),
    repairDownload: () => rmSync(at("download-fails")),
    async remove() {
      await host.stop();
      await host.cleanUp();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
const firstQuestion = (page: Page) => heading(page, "Hi! Which one do you already use?");
const starterQuestion = (page: Page) => heading(page, "What shall we start with?");
const account = (page: Page, id: string) => page.locator(`.guided-account[data-account="${id}"]`);
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const userMessages = (page: Page) => page.locator(".timeline:visible .message.user");
const sidewaysOverflow = (page: Page) => page.locator(".guided").evaluate((guided) => guided.scrollWidth - guided.clientWidth);

let computer: ReturnType<typeof newComputer>;

/** The host also looks in these whatever its PATH and home are, so no test host there is a computer without Copilot. */
const hasCopilotOfItsOwn = () => (onWindows ? programOnRegistryPath("copilot") !== "" : ["/opt/homebrew/bin/copilot", "/usr/local/bin/copilot"].some(existsSync));

test.skip(hasCopilotOfItsOwn, "This machine has a Copilot the test host would find");

test.beforeEach(async () => {
  computer = newComputer();
  await computer.host.start();
});

test.afterEach(async () => computer.remove());

test("a newcomer picks their account and gets it installed, signed in and a first conversation", async ({ page }) => {
  await signIn(page, computer.host);
  await expect(firstQuestion(page)).toBeVisible();
  await account(page, "copilot").click();
  await expect(page.getByText("Downloads the official program (Copilot, from GitHub).")).toBeVisible();

  computer.holdDownload();
  await button(page, "Download and sign in").click();
  await expect(page.locator(".guided-busy")).toHaveText("Downloading…");
  computer.releaseDownload();

  await expect(page.locator(".guided-code strong")).toHaveText("ABCD-1234");
  await expect(page.getByRole("link", { name: "Open the sign-in page" })).toHaveAttribute("href", DEVICE_PAGE);
  await expect(button(page, "Copy link")).toBeVisible();
  computer.approveDevice();

  await expect(starterQuestion(page)).toBeVisible();
  const request = page.getByRole("textbox", { name: "Write here what you need help with…" });
  await expect(request).toBeFocused();
  await request.fill("FOLDER");
  await request.press("Enter");
  await expect(userMessages(page)).toHaveText("FOLDER");
  await expect(page.locator(".timeline:visible .message.agent")).toHaveText(`Working in ${realpathSync(join(computer.home, "Mirador"))}`);
});

test("an account already installed and signed in is one click from a task", async ({ page }) => {
  computer.install("copilot");
  computer.markSignedIn("copilot");
  await signIn(page, computer.host);
  await expect(account(page, "copilot")).toContainText("You're signed in");
  await expect(page.locator(".guided-account").first()).toHaveAttribute("data-account", "copilot");
  await account(page, "copilot").click();

  await expect(starterQuestion(page)).toBeVisible();
  await button(page, "Make a weekly meal plan with a shopping list").click();
  await expect(userMessages(page)).toHaveText("Make a weekly meal plan with a shopping list. Show it on the canvas.");
});

test("a sign-in under way is still there after a reload", async ({ page }) => {
  computer.install("copilot");
  await signIn(page, computer.host);
  await expect(account(page, "copilot")).toContainText("Already installed");
  await account(page, "copilot").click();
  await expect(page.locator(".guided-steps h3")).toHaveText(["Sign in in your browser"]);
  await button(page, "Sign in").click();
  await expect(page.locator(".guided-code strong")).toHaveText("ABCD-1234");

  await page.reload();
  await expect(page.locator(".guided-code strong")).toHaveText("ABCD-1234");
  computer.approveDevice();
  await expect(starterQuestion(page)).toBeVisible();
});

test("choosing another ends the sign-in", async ({ page }) => {
  computer.install("copilot");
  await signIn(page, computer.host);
  await account(page, "copilot").click();
  await button(page, "Sign in").click();
  await expect(page.locator(".guided-code strong")).toHaveText("ABCD-1234");
  const signingIn = computer.signInPid("copilot");

  await button(page, "Choose another").click();
  await expect(firstQuestion(page)).toBeVisible();
  await expect.poll(() => isRunning(signingIn)).toBe(false);
  await page.reload();
  await expect(firstQuestion(page)).toBeVisible();
});

test("how far the download is shows on a bar, which moves while that is not known", async ({ page }) => {
  await signIn(page, computer.host);
  await account(page, "copilot").click();
  computer.holdDownload();
  await button(page, "Download and sign in").click();
  const busy = page.locator(".guided-busy");
  const bar = page.getByRole("progressbar", { name: "Downloading…" });
  const beside = page.locator(".guided-progress");
  await expect(busy).toHaveText("Downloading…");
  await expect(bar).toHaveJSProperty("position", -1);
  await expect(beside).toHaveText("");

  computer.drawDownloaded("42.7");
  await expect(bar).toHaveAttribute("value", "42");
  await expect(beside).toHaveText("42%");
  await expect(busy).toHaveText("Downloading…");
  await page.reload();
  await expect(bar).toHaveAttribute("value", "42");
  await expect(beside).toHaveText("42%");
  await page.setViewportSize({ width: 360, height: 740 });
  expect(await sidewaysOverflow(page)).toBe(0);

  computer.drawDownloaded("100.0");
  await expect(busy).toHaveText("Installing…");
  await expect(page.getByRole("progressbar", { name: "Installing…" })).toHaveJSProperty("position", -1);
  await expect(beside).toHaveText("");

  computer.releaseDownload();
  await expect(page.locator(".guided-code strong")).toHaveText("ABCD-1234");
  await expect(page.getByRole("progressbar")).toHaveCount(0);
});

test("a download that failed can be tried again", async ({ page }) => {
  computer.breakDownload();
  await signIn(page, computer.host);
  await account(page, "copilot").click();
  await button(page, "Download and sign in").click();
  await expect(heading(page, "The download didn't work")).toBeVisible();
  await expect(page.getByText("Check your internet connection, then try again.")).toBeVisible();
  const log = page.locator(".guided-log pre");
  await expect(log).toBeHidden();
  await page.getByText("What the program said").click();
  await expect(log).toContainText("Could not resolve host");

  computer.repairDownload();
  await button(page, "Try again").click();
  await expect(page.locator(".guided-code strong")).toHaveText("ABCD-1234");

  await button(page, "Choose another").click();
  await expect(account(page, "copilot")).toContainText("Already installed");
});

test("a code the sign-in page gives is pasted back", async ({ page }) => {
  computer.install("agy");
  await signIn(page, computer.host);
  await account(page, "google").click();
  await button(page, "Sign in").click();
  await expect(page.getByRole("link", { name: "Open the sign-in page" })).toHaveAttribute("href", /^https:\/\/accounts\.google\.com\//);
  await page.setViewportSize({ width: 360, height: 740 });
  expect(await sidewaysOverflow(page), "beside the sidebar").toBe(0);
  await button(page, "Hide the sidebar").click();
  expect(await sidewaysOverflow(page), "on its own").toBe(0);
  await page.getByLabel("Did the page give you a code? Paste it here.").fill(PASTED_CODE);
  await button(page, "Continue").click();
  await expect(starterQuestion(page)).toBeVisible();
});

test("without an account, everything goes to the free model that keeps nothing", async ({ page }) => {
  computer.installOpencode({ freeModel: true });
  await signIn(page, computer.host);
  await account(page, "free").click();
  await expect(page.getByText("doesn't keep what you write or learn from it")).toBeVisible();
  await button(page, "Start").click();

  await expect(starterQuestion(page)).toBeVisible();
  const request = page.getByRole("textbox", { name: "Write here what you need help with…" });
  await request.fill("CHOICES");
  await request.press("Enter");
  await expect(page.locator(".timeline:visible .message.agent")).toContainText(`On model ${FREE_MODEL}`);
});

test("without an account, and with the free model gone, nothing starts on another model", async ({ page }) => {
  computer.installOpencode({ freeModel: false });
  await signIn(page, computer.host);
  await account(page, "free").click();
  await button(page, "Start").click();
  await expect(page.getByRole("alert")).toContainText("The free model that keeps nothing you write isn't available now. Choose an account instead.");

  await button(page, "Choose another").click();
  await expect(firstQuestion(page)).toBeVisible();
});

test("a developer sets up by hand, and can go back", async ({ page }) => {
  await signIn(page, computer.host);
  await button(page, "I'm a developer, I'll set it up myself").click();
  await expect(heading(page, "Install an agent to start")).toBeVisible();
  await button(page, "Back to choosing an account").click();
  await expect(firstQuestion(page)).toBeVisible();
});

test("after setup, Profiles sets up a second account and fits cleanly on mobile", async ({ page }) => {
  computer.installOpencode({ freeModel: true });
  await signIn(page, computer.host);
  await account(page, "free").click();
  await button(page, "Start").click();
  await expect(starterQuestion(page)).toBeVisible();

  const dialog = await openProfiles(page);
  await dialog.locator(".profile-list li", { hasText: "Set up an account" }).click();
  await expect(dialog.getByRole("heading", { name: "Set up an account", exact: true })).toBeVisible();
  await expect(dialog.locator('.guided-account[data-account="free"]')).toContainText("Profile set up");

  await page.setViewportSize({ width: 360, height: 740 });
  expect(await dialog.locator(".guided.in-profiles").evaluate((guided) => guided.scrollWidth - guided.clientWidth)).toBe(0);
  await page.setViewportSize({ width: 1280, height: 720 });

  await dialog.locator('.guided-account[data-account="copilot"]').click();
  computer.holdDownload();
  await dialog.getByRole("button", { name: "Download and sign in", exact: true }).click();
  await expect(dialog.locator(".guided-busy")).toHaveText("Downloading…");
  computer.releaseDownload();

  await expect(dialog.locator(".guided-code strong")).toHaveText("ABCD-1234");
  computer.approveDevice();

  await expect(dialog.getByRole("status")).toHaveText("GitHub Copilot is ready.");
  await expect(dialog.locator(".profile-list li.selected")).toContainText("Copilot");
});

test("after setup, an already signed-in account can add a profile and sign in again without duplicating it", async ({ page }) => {
  computer.installOpencode({ freeModel: true });
  computer.install("copilot");
  computer.markSignedIn("copilot");
  await signIn(page, computer.host);
  await account(page, "free").click();
  await button(page, "Start").click();
  await expect(starterQuestion(page)).toBeVisible();

  const dialog = await openProfiles(page);
  await dialog.locator(".profile-list li", { hasText: "Set up an account" }).click();
  const copilot = dialog.locator('.guided-account[data-account="copilot"]');
  await expect(copilot).toContainText("You're signed in");
  await copilot.click();

  await expect(dialog.getByText("You're already signed in. Add a profile to use it in Mirador, or sign in with another account.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Sign in again", exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Add profile", exact: true }).click();

  await expect(dialog.getByRole("status")).toHaveText("GitHub Copilot is ready.");
  await expect(dialog.locator(".profile-list li.selected")).toContainText("Copilot");

  await dialog.locator(".profile-list li", { hasText: "Set up an account" }).click();
  await expect(copilot).toContainText("You're signed in");
  await expect(copilot).toContainText("Profile set up");
  await copilot.click();

  await expect(dialog.getByText("This account is already set up. You can sign in again to refresh it or switch accounts.")).toBeVisible();
  await dialog.getByRole("button", { name: "Sign in again", exact: true }).click();
  await expect(dialog.locator(".guided-code strong")).toHaveText("ABCD-1234");
  computer.approveDevice();

  await expect(dialog.getByRole("status")).toHaveText("GitHub Copilot is ready.");
  await expect(dialog.locator(".profile-list li", { hasText: "Copilot" })).toHaveCount(1);
});

test("after setup, setting up the free account and retrying a failed sign-in again work from Profiles", async ({ page }) => {
  computer.install("agy");
  computer.markSignedIn("agy");
  computer.installOpencode({ freeModel: true });
  await signIn(page, computer.host);
  await expect(account(page, "google")).toContainText("You're signed in");
  await account(page, "google").click();
  await expect(starterQuestion(page)).toBeVisible();

  const dialog = await openProfiles(page);
  await dialog.locator(".profile-list li", { hasText: "Set up an account" }).click();
  await dialog.locator('.guided-account[data-account="free"]').click();
  await dialog.getByRole("button", { name: "Add profile", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("The free model is ready.");
  await expect(dialog.locator(".profile-list li.selected")).toContainText("opencode (free)");

  await dialog.locator(".profile-list li", { hasText: "Set up an account" }).click();
  const google = dialog.locator('.guided-account[data-account="google"]');
  await expect(google).toContainText("You're signed in");
  await expect(google).toContainText("Profile set up");
  await google.click();
  await dialog.getByRole("button", { name: "Sign in again", exact: true }).click();
  await dialog.getByLabel("Did the page give you a code? Paste it here.").fill("wrong-code");
  await dialog.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "The sign-in didn't finish", exact: true })).toBeVisible();

  await dialog.getByRole("button", { name: "Try again", exact: true }).click();
  await dialog.getByLabel("Did the page give you a code? Paste it here.").fill(PASTED_CODE);
  await dialog.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("Google Gemini is ready.");
  await expect(dialog.locator(".profile-list li", { hasText: "Antigravity" })).toHaveCount(1);
});

test("easy setup opens from the command palette, Settings, and a gone free model error", async ({ page }) => {
  computer.installOpencode({ freeModel: true });
  await signIn(page, computer.host);
  await account(page, "free").click();
  await button(page, "Start").click();
  await expect(starterQuestion(page)).toBeVisible();
  const request = page.getByRole("textbox", { name: "Write here what you need help with…" });
  await request.fill("CHOICES");
  await request.press("Enter");
  await expect(page.locator(".timeline:visible .message.agent")).toContainText(`On model ${FREE_MODEL}`);

  const primary = await primaryModifier(page);
  await page.keyboard.press(`${primary}+KeyK`);
  await page.locator(".palette").getByText("Set up an account", { exact: true }).click();
  const profiles = page.getByRole("dialog", { name: "Profiles" });
  await expect(profiles.getByRole("heading", { name: "Set up an account", exact: true })).toBeVisible();
  await profiles.getByRole("button", { name: "Close" }).click();

  const settings = await openSettings(page, "Host");
  await settings.getByRole("button", { name: "Set up an account", exact: true }).click();
  await expect(profiles.getByRole("heading", { name: "Set up an account", exact: true })).toBeVisible();
  await profiles.getByRole("button", { name: "Close" }).click();

  computer.installOpencode({ freeModel: false });
  await computer.host.restart();
  await reloadFromRestartedHost(page);
  await sendMessage(page, "CHOICES");
  const errorLine = page.locator(".timeline:visible .error-line.sign-in-line");
  await expect(errorLine).toContainText("The free model that keeps nothing you write isn't available now. Choose an account instead.");
  await errorLine.getByRole("button", { name: "Set up an account", exact: true }).click();
  await expect(profiles.getByRole("heading", { name: "Set up an account", exact: true })).toBeVisible();
});

test.describe("in Hungarian", () => {
  test.use({ locale: "hu-HU" });

  test("the first screens speak Hungarian", async ({ page }) => {
    computer.install("copilot");
    computer.markSignedIn("copilot");
    await page.goto(computer.host.authUrl);
    await expect(heading(page, "Szia! Melyiket használod már?")).toBeVisible();
    await expect(account(page, "copilot")).toContainText("Be vagy jelentkezve");
    await account(page, "chatgpt").click();
    await expect(button(page, "Letöltés és belépés")).toBeVisible();
    await button(page, "Másikat választok").click();
    await account(page, "copilot").click();
    await expect(heading(page, "Mivel kezdjük?")).toBeVisible();
    await expect(button(page, "Csinálj heti étrendet bevásárlólistával")).toBeVisible();
  });
});
