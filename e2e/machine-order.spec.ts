import { expect, test, type Locator, type Page } from "@playwright/test";
import { dragOnto, openSettings, signIn } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

const laptop = new TestHost();
const joinedLaptop = new TestHost();
const server = new TestHost();

test.beforeAll(async () => {
  await Promise.all([laptop.start(), joinedLaptop.start(), server.start()]);
});
test.afterAll(async () => {
  await Promise.all([laptop.stop(), joinedLaptop.stop(), server.stop()]);
  await Promise.all([laptop.cleanUp(), joinedLaptop.cleanUp(), server.cleanUp()]);
});

const LONGER_THAN_A_TOOLTIP_WAITS_MS = 1000;

const unreachableAt = (port: number) => `http://127.0.0.1:${port}`;
const railOf = (page: Page) => page.getByRole("navigation", { name: "Machines" });
const railButton = (page: Page, name: string) => railOf(page).getByRole("button", { name, exact: true });
const machinesDialog = (page: Page) => page.getByRole("dialog", { name: "Machines" });
const listIn = (machines: Locator) => machines.getByRole("list", { name: "Machines" });
const rowIn = (machines: Locator, name: string) => listIn(machines).getByRole("listitem").filter({ hasText: name });

const expectRailOrder = (page: Page, names: string[]) =>
  expect.poll(() => railOf(page).locator("[data-reorder-id]").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")))).toEqual(names);

const expectDropLine = (item: Locator) =>
  expect
    .poll(() =>
      item.evaluate((element) => {
        const { width, height } = getComputedStyle(element, "::after");
        return { height, drawnAcross: parseFloat(width) > 20 };
      }),
    )
    .toEqual({ height: "2px", drawnAcross: true });

async function addMachine(machines: Locator, name: string, address: string) {
  await machines.getByLabel("Name").fill(name);
  await machines.getByLabel("Address or invite link").fill(address);
  await machines.getByRole("button", { name: "Add", exact: true }).click();
  await expect(rowIn(machines, name)).toBeVisible();
  await expect(machines.getByLabel("Name")).toHaveValue("");
}

test("machines are dragged into an order in the rail and in Machines…, which every page keeps", async ({ page, browser }) => {
  await signIn(page, laptop);
  await page.locator(".sidebar").getByRole("button", { name: "Machines…" }).click();
  const machines = machinesDialog(page);
  const listedNames = listIn(machines).locator(".machine-name");
  const grips = listIn(machines).locator(".machine-grip");
  const row = (name: string) => rowIn(machines, name);
  const grip = (name: string) => row(name).locator(".machine-grip");
  const button = (name: string) => railButton(page, name);
  const thisComputer = railOf(page).getByRole("button", { name: "This computer" });

  await test.step("one machine can't be dragged, so a click that slips still opens it, and machines are listed by name before any is moved", async () => {
    await addMachine(machines, "Charlie", unreachableAt(9));
    await expect(grips).toHaveCount(0);
    await machines.getByRole("button", { name: "Close" }).click();
    const only = (await button("Charlie").boundingBox())!;
    await page.mouse.move(only.x + 10, only.y + 10);
    await page.mouse.down();
    await page.mouse.move(only.x + 20, only.y + 20, { steps: 5 });
    await page.mouse.up();
    await expect(button("Charlie")).toHaveAttribute("aria-current", "true");
    await thisComputer.click();
    await railOf(page).getByRole("button", { name: "Machines…" }).click();
    await addMachine(machines, "Alpha", unreachableAt(10));
    await addMachine(machines, "Bravo", unreachableAt(11));
    await expect(grips).toHaveCount(3);
    await expect(listedNames).toHaveText(["Alpha", "Bravo", "Charlie"]);
    await machines.getByRole("button", { name: "Close" }).click();
    await expectRailOrder(page, ["Alpha", "Bravo", "Charlie"]);
  });

  const otherPage = await (await browser.newContext()).newPage();
  await signIn(otherPage, laptop);
  await expectRailOrder(otherPage, ["Alpha", "Bravo", "Charlie"]);

  await test.step("a drag in the rail shows where the machine would land, moves it there, and doesn't open it", async () => {
    await dragOnto(page, button("Charlie"), button("Alpha"), "top");
    await expect(button("Charlie")).toHaveClass(/dragged/);
    await expect(button("Alpha")).toHaveClass(/drop-before/);
    await expectDropLine(button("Alpha"));
    await page.waitForTimeout(LONGER_THAN_A_TOOLTIP_WAITS_MS);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await page.mouse.up();
    await expectRailOrder(page, ["Charlie", "Alpha", "Bravo"]);
    await expect(button("Charlie")).not.toHaveClass(/dragged/);
    await expect(button("Charlie")).toHaveAttribute("aria-current", "false");
    await expect(thisComputer).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
  });

  await test.step("a drag let go back over the button it started on neither moves nor opens the machine", async () => {
    const start = (await button("Alpha").boundingBox())!;
    await dragOnto(page, button("Alpha"), button("Bravo"), "bottom");
    await expect(button("Bravo")).toHaveClass(/drop-after/);
    await expectDropLine(button("Bravo"));
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2, { steps: 10 });
    await page.mouse.up();
    await expect(button("Alpha")).toHaveAttribute("aria-current", "false");
    await expect(thisComputer).toHaveAttribute("aria-current", "true");
    await expectRailOrder(page, ["Charlie", "Alpha", "Bravo"]);
  });

  await test.step("Esc cancels a drag, and letting go later over the button it started on doesn't open the machine", async () => {
    const start = (await button("Alpha").boundingBox())!;
    await dragOnto(page, button("Alpha"), button("Bravo"), "bottom");
    await expect(button("Bravo")).toHaveClass(/drop-after/);
    await page.keyboard.press("Escape");
    await expect(button("Bravo")).not.toHaveClass(/drop-after/);
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2, { steps: 10 });
    await page.waitForTimeout(200);
    await page.mouse.up();
    await expect(button("Alpha")).toHaveAttribute("aria-current", "false");
    await expect(thisComputer).toHaveAttribute("aria-current", "true");
    await expectRailOrder(page, ["Charlie", "Alpha", "Bravo"]);
  });

  await test.step("another page of this host follows, and a reload keeps the order", async () => {
    await expectRailOrder(otherPage, ["Charlie", "Alpha", "Bravo"]);
    await page.reload();
    await expectRailOrder(page, ["Charlie", "Alpha", "Bravo"]);
  });

  await test.step("a plain click on a rail button still opens its machine", async () => {
    await button("Alpha").click();
    await expect(button("Alpha")).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("region", { name: "Join Alpha" })).toBeVisible();
    await thisComputer.click();
  });

  await test.step("in Machines… a row is dragged by its grip, and the rail follows", async () => {
    await railOf(page).getByRole("button", { name: "Machines…" }).click();
    await expect(listedNames).toHaveText(["Charlie", "Alpha", "Bravo"]);
    await dragOnto(page, grip("Bravo"), row("Charlie"), "top");
    await expect(row("Bravo")).toHaveClass(/dragged/);
    await expect(row("Charlie")).toHaveClass(/drop-before/);
    await expectDropLine(row("Charlie"));
    await page.mouse.up();
    await expect(listedNames).toHaveText(["Bravo", "Charlie", "Alpha"]);
    await expectRailOrder(page, ["Bravo", "Charlie", "Alpha"]);
    await expectRailOrder(otherPage, ["Bravo", "Charlie", "Alpha"]);
  });

  await test.step("Esc during a drag cancels it and leaves the dialog open", async () => {
    await dragOnto(page, grip("Alpha"), row("Bravo"), "top");
    await expect(row("Bravo")).toHaveClass(/drop-before/);
    await page.keyboard.press("Escape");
    await expect(row("Bravo")).not.toHaveClass(/drop-before/);
    await expect(page.locator("body")).not.toHaveClass(/reordering/);
    await page.mouse.up();
    await expect(machines).toBeVisible();
    await expect(listedNames).toHaveText(["Bravo", "Charlie", "Alpha"]);
  });

  await test.step("a machine added after that comes last", async () => {
    await addMachine(machines, "Aardvark", unreachableAt(12));
    await expect(listedNames).toHaveText(["Bravo", "Charlie", "Alpha", "Aardvark"]);
    await expectRailOrder(page, ["Bravo", "Charlie", "Alpha", "Aardvark"]);
  });

  await otherPage.context().close();
});

test("the shown machine is dragged across its own view to another place without reloading it", async ({ page, browser }) => {
  const serverPage = await (await browser.newContext()).newPage();
  await signIn(serverPage, server);
  const invite = await openSettings(serverPage, "Devices");
  await invite.getByRole("button", { name: "Invite a device" }).click();
  const code = (await invite.locator(".invite-code").textContent())!;

  await signIn(page, joinedLaptop);
  await page.locator(".sidebar").getByRole("button", { name: "Machines…" }).click();
  const machines = machinesDialog(page);
  await addMachine(machines, "Able", server.origin);
  await addMachine(machines, "Beta", unreachableAt(9));
  await rowIn(machines, "Able").getByRole("button", { name: "Open", exact: true }).click();
  const join = page.getByRole("region", { name: "Join Able" });
  await join.getByLabel("Invite code or link").fill(code);
  await join.getByRole("button", { name: "Join", exact: true }).click();
  const ableView = page.frameLocator('iframe[aria-label="Able"]');
  await expect(ableView.getByRole("button", { name: "Settings…" })).toBeVisible();
  await ableView.locator("body").evaluate(() => Object.assign(window, { loadedBeforeTheDrag: true }));
  await expectRailOrder(page, ["Able", "Beta"]);

  const pressed = (await railButton(page, "Able").boundingBox())!;
  const target = (await railButton(page, "Beta").boundingBox())!;
  const view = (await page.locator('iframe[aria-label="Able"]').boundingBox())!;
  const x = pressed.x + pressed.width / 2;
  const y = pressed.y + pressed.height / 2;
  const overTheView = view.x + view.width / 2;
  const landing = target.y + target.height - 3;
  expect(await page.evaluate(([left, top]) => document.elementFromPoint(left!, top!)?.getAttribute("aria-label"), [overTheView, landing])).toBe("Able");

  await test.step("a press that slips into the view before it counts as a drag, and is let go there, leaves no drag behind", async () => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 2, y);
    await page.mouse.move(overTheView, y);
    await page.mouse.up();
    await page.mouse.move(x, y);
    await page.mouse.move(x, landing, { steps: 5 });
    await expect(page.locator("body")).not.toHaveClass(/reordering/);
    await expectRailOrder(page, ["Able", "Beta"]);
  });

  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 10);
  await page.mouse.move(overTheView, y + 10, { steps: 10 });
  await page.mouse.move(overTheView, landing, { steps: 5 });
  await page.mouse.up();

  await expectRailOrder(page, ["Beta", "Able"]);
  await expect(page.locator("body")).not.toHaveClass(/reordering/);
  expect(await ableView.locator("body").evaluate(() => "loadedBeforeTheDrag" in window)).toBe(true);
  await serverPage.context().close();
});
