import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import { addWorkspace, callCanvasTool, signIn, startConversation } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

const host = new TestHost();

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
