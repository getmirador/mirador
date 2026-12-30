import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { addWorkspace, callCanvasTool, signIn, startConversation } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

const host = new TestHost();

// Later tests use the workspace the first one adds; after a failure, a new worker would start an empty host for them.
test.describe.configure({ mode: "serial" });
test.beforeAll(() => host.start());
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

const SAMPLE_RATE = 8000;

/** A quiet tone as a WAV file, long enough to be still playing when the test looks. */
function tone(seconds: number) {
  const samples = Buffer.alloc(seconds * SAMPLE_RATE * 2);
  for (let index = 0; index < seconds * SAMPLE_RATE; index++) samples.writeInt16LE(Math.round(Math.sin(index / 5) * 500), index * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const PICTURE = { width: 1200, height: 800 };

/** A picture with a grid over it, so a part of it looks different enlarged. */
const pictureDataUrl = (page: Page, color: string) =>
  page.evaluate(
    ({ width, height, color }) => {
      const canvas = Object.assign(document.createElement("canvas"), { width, height });
      const drawing = canvas.getContext("2d")!;
      drawing.fillStyle = color;
      drawing.fillRect(0, 0, width, height);
      drawing.fillStyle = "#fff";
      for (let x = 0; x < width; x += 100) drawing.fillRect(x, 0, 4, height);
      for (let y = 0; y < height; y += 100) drawing.fillRect(0, y, width, 4);
      return canvas.toDataURL("image/png");
    },
    { ...PICTURE, color },
  );

const enlargedPicture = (page: Page) => page.getByRole("dialog", { name: "Image" }).locator("img");

/** The width a picture is drawn at, as object-fit: contain leaves room beside it in its box. */
const drawnWidth = (picture: Locator) =>
  picture.evaluate((node: HTMLImageElement) => {
    const { width, height } = node.getBoundingClientRect();
    return Math.min(width, height * (node.naturalWidth / node.naturalHeight));
  });

async function askWithPictures(page: Page) {
  const conversationId = await startConversation(page);
  const [red, blue] = [await pictureDataUrl(page, "#c0392b"), await pictureDataUrl(page, "#2c5fb3")];
  writeFileSync(join(host.projectDir, "red.png"), Buffer.from(red.split(",")[1]!, "base64"));
  const answer = callCanvasTool(host, conversationId, "ask", {
    question: "Which cover?",
    options: [
      { label: "Red", file: "red.png" },
      { label: "Blue", html: `<img alt="blue cover" src="${blue}" style="width:100%">` },
    ],
  });
  await expect(page.locator(".ask-option")).toHaveCount(2);
  return { answer, red: page.getByRole("button", { name: "Enlarge the picture of Red" }), blue: page.locator(".ask-option").nth(1).frameLocator("iframe").getByAltText("blue cover") };
}

const isPlaying = (sound: Locator) => sound.evaluate((node: HTMLAudioElement) => !node.paused && node.currentTime > 0);

test("the user hears and sees the files of a question's options on the canvas, one sound at a time, and picks one", async ({ page }) => {
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const conversationId = await startConversation(page);
  mkdirSync(join(host.projectDir, "takes"));
  for (const take of ["one", "two"]) writeFileSync(join(host.projectDir, "takes", `${take}.wav`), tone(30));
  writeFileSync(join(host.projectDir, "cover.png"), PIXEL);

  expect(await callCanvasTool(host, conversationId, "ask", { question: "Which voice?", options: [{ label: "Warm", file: "takes/gone.wav" }, { label: "Bright" }] })).toContain(
    "The file of Warm, takes/gone.wav, isn't there.",
  );
  await expect(page.locator(".ask")).toHaveCount(0);

  const answer = callCanvasTool(host, conversationId, "ask", {
    question: "Which voice?",
    options: [
      { label: "Warm", file: "takes/one.wav" },
      { label: "Bright", file: "takes/two.wav" },
      { label: "Only the cover", file: "cover.png" },
    ],
  });
  const options = page.locator(".ask-option");
  await expect(options).toHaveCount(3);
  const [warm, bright] = [options.nth(0).locator("audio"), options.nth(1).locator("audio")];
  await expect.poll(() => warm.evaluate((node: HTMLAudioElement) => node.duration)).toBe(30);
  await expect.poll(() => options.nth(2).locator("img").evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(1);

  const box = (await warm.boundingBox())!;
  expect(box.width, "the timeline has room beside the buttons").toBeGreaterThan(270);
  await warm.click({ position: { x: 20, y: box.height / 2 } });
  await expect.poll(() => isPlaying(warm)).toBe(true);
  await expect(options.nth(0).getByRole("radio"), "playing a sound doesn't choose its option").not.toBeChecked();

  await bright.evaluate((node: HTMLAudioElement) => node.play());
  await expect.poll(() => isPlaying(bright)).toBe(true);
  expect(await warm.evaluate((node: HTMLAudioElement) => node.paused)).toBe(true);

  const seeking = await page.request.get(await bright.evaluate((node: HTMLAudioElement) => node.src), { headers: { Range: "bytes=0-3" } });
  expect(seeking.status()).toBe(206);
  expect(await seeking.text()).toBe("RIFF");

  await page.goto(host.origin);
  const waiting = page.locator(".home").getByRole("region", { name: "Waiting for you" }).locator("li");
  await expect(waiting).toContainText("Which voice?");
  await expect(waiting.getByRole("button", { name: "Warm" }), "the home page doesn't answer what it can't play").toHaveCount(0);
  await waiting.locator(".home-row-words").click();

  await options.nth(1).getByRole("radio").check();
  await page.locator(".ask").getByRole("button", { name: "Submit" }).click();
  expect(await answer).toContain("Bright");
});

test("a click on a question's picture, an option's file or one in its page, shows it over the window, where the wheel enlarges it further, without choosing the option", async ({ page }) => {
  await signIn(page, host);
  const { answer, red, blue } = await askWithPictures(page);
  const enlarged = enlargedPicture(page);

  for (const picture of [red, blue]) {
    const shownWidth = await drawnWidth(picture === red ? red.locator("img") : blue);
    // A click scrolls and clicks at once, which can miss inside an option's page; scroll first and let it settle.
    await picture.scrollIntoViewIfNeeded();
    await picture.click();
    await expect.poll(() => drawnWidth(enlarged)).toBeGreaterThan(shownWidth * 1.2);
    await page.keyboard.press("1");
    await page.keyboard.press("Escape");
    await expect(enlarged).toHaveCount(0);
  }
  for (const option of await page.locator(".ask-option").all()) await expect(option.getByRole("radio"), "looking closer doesn't choose").not.toBeChecked();

  await red.click();
  const fitted = await drawnWidth(enlarged);
  const { width, height } = page.viewportSize()!;
  await page.mouse.move(width / 2, height / 2);
  await page.mouse.wheel(0, -400);
  await expect.poll(() => drawnWidth(enlarged)).toBeGreaterThan(fitted * 1.5);
  const before = (await enlarged.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(width / 2 + 60, height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await enlarged.boundingBox())!.x - before.x), "a drag moves it, and doesn't close it").toBeGreaterThan(40);
  await page.mouse.click(width / 2, height / 2);
  await expect(enlarged).toHaveCount(0);

  await page.locator(".ask-option").first().getByText("Red").click();
  await page.locator(".ask").getByRole("button", { name: "Submit" }).click();
  expect(await answer).toContain("Red");
});

test.describe("on a phone", () => {
  test.use({ hasTouch: true });

  test("a tap opens a question's picture, two fingers or a double tap enlarge it, a finger moves it, and a tap closes it", async ({ page }) => {
    await signIn(page, host);
    const { answer, red, blue } = await askWithPictures(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("button.toggle-sidebar").first().click();
    await expect(page.locator(".sidebar")).toHaveCount(0);
    const enlarged = enlargedPicture(page);
    const touch = await page.context().newCDPSession(page);
    const fingers = async (...steps: { x: number; y: number }[][]) => {
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: steps[0]! });
      for (const touchPoints of steps.slice(1)) await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints });
      // Lifted in motion they would fling, and Chrome takes a tap right after for one that stops the fling.
      await page.waitForTimeout(300);
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    const apart = (gap: number) => [{ x: 195 - gap / 2, y: 422 }, { x: 195 + gap / 2, y: 422 }];

    await blue.scrollIntoViewIfNeeded();
    await blue.tap();
    await expect.poll(() => drawnWidth(enlarged), "it is as wide as the phone").toBe(390);
    await page.touchscreen.tap(195, 422);
    await expect(enlarged).toHaveCount(0);

    await red.scrollIntoViewIfNeeded();
    await red.tap();
    await expect.poll(() => drawnWidth(enlarged)).toBe(390);
    await fingers(apart(100), apart(150), apart(200), apart(250), apart(300));
    await expect.poll(() => drawnWidth(enlarged)).toBeGreaterThan(390 * 2.5);
    const before = (await enlarged.boundingBox())!;
    await fingers([{ x: 195, y: 422 }], [{ x: 215, y: 422 }], [{ x: 245, y: 422 }], [{ x: 275, y: 422 }]);
    await expect.poll(async () => Math.round((await enlarged.boundingBox())!.x - before.x)).toBeGreaterThan(50);

    await page.touchscreen.tap(195, 422);
    await page.touchscreen.tap(195, 422);
    await expect.poll(() => drawnWidth(enlarged), "a double tap fits it to the window again").toBe(390);
    await page.touchscreen.tap(195, 422);
    await page.touchscreen.tap(195, 422);
    await expect.poll(() => drawnWidth(enlarged), "and another enlarges it").toBe(390 * 2.5);
    await page.touchscreen.tap(195, 422);
    await expect(enlarged).toHaveCount(0);

    await page.locator(".ask-option").first().getByText("Red").tap();
    await page.locator(".ask").getByRole("button", { name: "Submit" }).tap();
    expect(await answer).toContain("Red");
  });
});
