import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { addWorkspace, openSettings, reloadFromRestartedHost, signIn, signInWithWorkspace, startConversation } from "./helpers.ts";
import { TestHost } from "./test-host.ts";

const host = new TestHost();

test.beforeAll(() => host.start());
test.afterAll(async () => {
  await host.stop();
  await host.cleanUp();
});

/** A first line with nowhere to break but anywhere, so wrapped it runs right up to the Copy button's corner. */
const LONG_URL = `https://elb.example.com/v2/loadbalancers/${"a1b2c3d4".repeat(30)}`;
const LONG_LOG_LINE = `2026-12-08T13:59:02.114Z INFO  lb-controller ${Array.from({ length: 30 }, (_, index) => `listener-${index}=created`).join(" ")}`;
const PLAIN_CODE = [LONG_URL, LONG_LOG_LINE, "done"].join("\n");
const TS_CODE = [
  `//${"e5f6a7b8".repeat(30)}`,
  `const loadBalancer = await elb.createLoadBalancer({ name: "lb-36083", subnets: [${Array.from({ length: 20 }, (_, index) => `"subnet-${index}"`).join(", ")}] });`,
  "console.log(loadBalancer.arn);",
].join("\n");
/** Chromium on Windows puts text on the clipboard with Windows line breaks, as pasting there expects. */
const asCopied = (code: string) => (process.platform === "win32" ? code.replaceAll("\n", "\r\n") : code);
const reply = ["The load balancer logs:", "", "```", PLAIN_CODE, "```", "", "And the call that made it:", "", "```ts", TS_CODE, "```"].join("\n");

const turn = [
  { type: "user-message", text: "show me the load balancer creation logs" },
  { type: "acp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } },
  { type: "turn-end", stopReason: "end_turn" },
];

const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
const scrollsSideways = (pre: Locator) => pre.evaluate((element) => element.scrollWidth > element.clientWidth);

/** Where the drawn text of each of the block's first two lines ends, from the boxes of its characters. */
const firstLinesEnds = (pre: Locator) =>
  pre.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element.querySelector("code")!);
    const boxes = [...range.getClientRects()].filter((box) => box.width > 0);
    const firstTop = Math.min(...boxes.map((box) => box.top));
    const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
    const endOfLine = (line: number) =>
      Math.max(...boxes.filter((box) => Math.round((box.top - firstTop) / lineHeight) === line).map((box) => box.right));
    return [endOfLine(0), endOfLine(1)];
  });

async function copySelectionOf(page: Page, element: Locator) {
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await element.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.keyboard.press("ControlOrMeta+KeyC");
  await expect.poll(() => clipboard(page)).not.toBe("");
  return (await clipboard(page)).replace(/\r?\n$/, "");
}

test("Wrap long lines in code blocks breaks a code block's long lines to fit, while Copy and a copied selection keep the lines as written", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, host);
  await addWorkspace(page, host.projectDir);
  const conversationId = await startConversation(page);
  await host.stop();
  execFileSync("bun", [join(import.meta.dirname, "seed-events.ts"), join(host.dataDir, "state.sqlite"), conversationId, JSON.stringify(turn)]);
  await host.start();
  await reloadFromRestartedHost(page);

  const blocks = [PLAIN_CODE, TS_CODE].map((code, index) => {
    const block = page.locator(".message.agent").first().locator(".copyable-code").nth(index);
    return { code, block, pre: block.locator("pre"), copy: block.locator(".code-copy") };
  });
  const [plain, highlighted] = blocks;
  const toggle = page.getByLabel("Wrap long lines in code blocks");
  await expect(plain.pre).toContainText("listener-29=created");
  await expect(highlighted.pre.locator(".token.keyword", { hasText: "const" })).toHaveCount(1);

  const heightsUnwrapped = await test.step("by default a long line scrolls sideways", async () => {
    for (const { pre } of blocks) {
      await expect(pre).toHaveAttribute("data-wrap", "scroll");
      expect(await scrollsSideways(pre)).toBe(true);
    }
    return Promise.all(blocks.map(async ({ pre }) => (await pre.boundingBox())!.height));
  });

  await test.step("switched on in Settings › Transcript, the lines break to fit the conversation, colored code too", async () => {
    await openSettings(page, "Transcript");
    await expect(toggle).not.toBeChecked();
    await toggle.check();
    await page.keyboard.press("Escape");
    for (const [index, { pre }] of blocks.entries()) {
      await expect.poll(() => scrollsSideways(pre)).toBe(false);
      const lineHeight = await pre.evaluate((element) => parseFloat(getComputedStyle(element).lineHeight));
      expect((await pre.boundingBox())!.height).toBeGreaterThan(heightsUnwrapped[index] + 2 * lineHeight);
    }
    await expect(highlighted.pre.locator(".token.keyword", { hasText: "const" })).toHaveCount(1);
  });

  await test.step("the first line ends before the Wrap and Copy buttons, which would otherwise cover its end with no scrolling to uncover it", async () => {
    for (const { block, pre, copy } of blocks) {
      await block.hover();
      await expect(copy).toHaveCSS("opacity", "1");
      const group = (await block.locator(".code-actions").boundingBox())!;
      const copyWidth = (await copy.boundingBox())!.width;
      const [firstEnd, secondEnd] = await firstLinesEnds(pre);
      expect(firstEnd, `first line ends at ${firstEnd}, the buttons start at ${group.x}`).toBeLessThanOrEqual(group.x);
      expect(group.x - firstEnd, "room reserved matches Wrap/Unwrap and Copy/Copied rather than the longer error label").toBeLessThan(copyWidth);
      expect(secondEnd, "the next line, below the buttons, runs on under their column").toBeGreaterThan(group.x + group.width / 2);
    }
  });

  await test.step("Copy takes each block as the agent wrote it, without the breaks the display adds", async () => {
    for (const { code, block, copy } of blocks) {
      await page.evaluate(() => navigator.clipboard.writeText(""));
      await block.hover();
      await copy.click();
      await expect.poll(() => clipboard(page)).toBe(asCopied(code));
    }
  });

  await test.step("so does copying a selection of a block", async () => {
    for (const { code, pre } of blocks) expect(await copySelectionOf(page, pre.locator("code"))).toBe(asCopied(code));
  });

  await test.step("the choice outlasts a reload, and switched off the lines scroll again", async () => {
    await page.reload();
    await expect(plain.pre).toContainText("listener-29=created");
    expect(await scrollsSideways(plain.pre)).toBe(false);
    await openSettings(page, "Transcript");
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await page.keyboard.press("Escape");
    await expect.poll(() => scrollsSideways(plain.pre)).toBe(true);
    await page.evaluate(() => navigator.clipboard.writeText(""));
    await plain.block.hover();
    await plain.copy.click();
    await expect.poll(() => clipboard(page)).toBe(asCopied(PLAIN_CODE));
  });
});

test("A code block's own Wrap button wraps just that block, and Unwrap brings back scrolling even with the setting on", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signInWithWorkspace(page, host);
  const conversationId = await startConversation(page);
  await host.stop();
  execFileSync("bun", [join(import.meta.dirname, "seed-events.ts"), join(host.dataDir, "state.sqlite"), conversationId, JSON.stringify(turn)]);
  await host.start();
  await reloadFromRestartedHost(page);

  const [first, second] = [PLAIN_CODE, TS_CODE].map((code, index) => {
    const block = page.locator(".message.agent").first().locator(".copyable-code").nth(index);
    return { code, block, pre: block.locator("pre"), wrap: block.locator(".code-wrap"), copy: block.locator(".code-copy") };
  });
  await expect(first.pre).toContainText("listener-29=created");
  for (const { pre } of [first, second]) await expect(pre).toHaveAttribute("data-wrap", "scroll");

  await test.step("both blocks scroll sideways and offer Wrap, with a hint saying so", async () => {
    for (const { pre, wrap } of [first, second]) {
      expect(await scrollsSideways(pre)).toBe(true);
      await expect(wrap).toHaveText("Wrap");
      await expect(wrap).toHaveAttribute("data-hint", /.+/);
    }
  });

  await test.step("a block's Wrap button wraps only that block, and its Copy still takes the code as written", async () => {
    await first.block.hover();
    await first.wrap.click();
    await expect.poll(() => scrollsSideways(first.pre)).toBe(false);
    await expect(first.wrap).toHaveText("Unwrap");
    await expect(first.pre).toHaveAttribute("data-wrap", "wrap");
    expect(await scrollsSideways(second.pre)).toBe(true);
    await expect(second.wrap).toHaveText("Wrap");

    await page.evaluate(() => navigator.clipboard.writeText(""));
    await first.block.hover();
    await first.copy.click();
    await expect.poll(() => clipboard(page)).toBe(asCopied(PLAIN_CODE));

    await first.block.hover();
    const group = (await first.block.locator(".code-actions").boundingBox())!;
    const [firstEnd] = await firstLinesEnds(first.pre);
    expect(firstEnd, `first line ends at ${firstEnd}, the buttons start at ${group.x}`).toBeLessThanOrEqual(group.x);
  });

  await test.step("Find in the conversation doesn't match the buttons' labels", async () => {
    await expect(first.wrap).toHaveText("Unwrap");
    await page.locator(".chat-header").getByRole("button", { name: "Find" }).click();
    const bar = page.getByRole("search");
    const tally = bar.locator(".find-tally");
    await bar.getByLabel("Find in this conversation").fill("listener-29");
    await expect(tally).toHaveText("1 of 1");
    for (const label of ["Unwrap", "Wrap", "Copy"]) {
      await bar.getByLabel("Find in this conversation").fill(label);
      await expect(tally, `"${label}" is a button label, not the reply's text`).toHaveText(/^No matches/);
    }
    await page.keyboard.press("Escape");
  });

  await test.step("Unwrap makes the block scroll again", async () => {
    await first.block.hover();
    await first.wrap.click();
    await expect.poll(() => scrollsSideways(first.pre)).toBe(true);
    await expect(first.wrap).toHaveText("Wrap");
    await expect(first.pre).toHaveAttribute("data-wrap", "scroll");
  });

  await test.step("a block returned to match the setting follows later setting changes again", async () => {
    await openSettings(page, "Transcript");
    await page.getByLabel("Wrap long lines in code blocks").check();
    await page.keyboard.press("Escape");
    for (const { pre, wrap } of [first, second]) {
      await expect.poll(() => scrollsSideways(pre)).toBe(false);
      await expect(wrap).toHaveText("Unwrap");
    }
  });

  await test.step("Unwrap on a block that wraps by the setting makes only it scroll, and keeps its choice across setting changes", async () => {
    await second.block.hover();
    await second.wrap.click();
    await expect.poll(() => scrollsSideways(second.pre)).toBe(true);
    await expect(second.wrap).toHaveText("Wrap");
    await expect(second.pre).toHaveAttribute("data-wrap", "scroll");
    expect(await scrollsSideways(first.pre)).toBe(false);

    await openSettings(page, "Transcript");
    await page.getByLabel("Wrap long lines in code blocks").uncheck();
    await page.getByLabel("Wrap long lines in code blocks").check();
    await page.keyboard.press("Escape");
    await expect.poll(() => scrollsSideways(first.pre)).toBe(false);
    expect(await scrollsSideways(second.pre), "the block overriding the setting stays scrolling").toBe(true);
    await expect(second.wrap).toHaveText("Wrap");
  });

  await test.step("multi-word Wrap translations stay single-line, inside the block, and clear of wrapped code in narrow blocks at large text sizes", async () => {
    await page.evaluate(() => {
      localStorage.setItem("mirador-language", "de");
      localStorage.setItem("mirador-font-scale", "200");
      localStorage.setItem("mirador-code-wrap", "wrap");
    });
    await page.reload();
    await expect(first.wrap).toHaveText("Nicht umbrechen");
    await first.block.evaluate((element) => {
      (element as HTMLElement).style.width = "260px";
    });
    await first.block.hover();
    const wrapLines = await first.wrap.evaluate((button) => {
      const range = document.createRange();
      range.selectNodeContents(button);
      const tops = [...range.getClientRects()].filter((box) => box.width > 0).map((box) => Math.round(box.top));
      return new Set(tops).size;
    });
    expect(wrapLines, "Nicht umbrechen stays on one line").toBe(1);
    const blockBox = (await first.block.boundingBox())!;
    const group = (await first.block.locator(".code-actions").boundingBox())!;
    expect(group.x, "buttons stay inside the block's left edge").toBeGreaterThanOrEqual(blockBox.x);
    expect(group.x + group.width, "buttons stay inside the block's right edge").toBeLessThanOrEqual(blockBox.x + blockBox.width);
    const overlaps = await first.pre.evaluate(
      (element, buttons) => {
        const range = document.createRange();
        range.selectNodeContents(element.querySelector("code")!);
        return [...range.getClientRects()]
          .filter((box) => box.width > 0)
          .some((box) => box.right > buttons.x && box.left < buttons.x + buttons.width && box.bottom > buttons.y && box.top < buttons.y + buttons.height);
      },
      group,
    );
    expect(overlaps, "buttons do not cover wrapped code even when line 1 drops below the float").toBe(false);
  });
});

test("in a narrow window the setting's longer translations wrap within Settings rather than run past its edge", async ({ page }) => {
  await signIn(page, host);
  await page.evaluate(() => localStorage.setItem("mirador-language", "es"));
  await page.reload();
  await page.getByRole("button", { name: "Configuración…" }).click();
  const settings = page.getByRole("dialog");
  await settings.getByRole("tab", { name: "Transcripción" }).click();
  await page.setViewportSize({ width: 340, height: 700 });
  const pageArea = settings.locator(".settings-page");
  const label = settings.locator("label", { hasText: "Ajustar las líneas largas en los bloques de código" });
  await label.scrollIntoViewIfNeeded();
  await expect(label).toBeVisible();
  const labelBox = (await label.boundingBox())!;
  const areaRight = await pageArea.evaluate((area) => area.getBoundingClientRect().left + area.clientLeft + area.clientWidth);
  expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(areaRight);
  const words = await label.evaluate((element) => [element.scrollWidth - element.clientWidth, element.getBoundingClientRect().height]);
  expect(words[0], "nothing of the label runs past its own box").toBeLessThanOrEqual(0);
  const checkbox = (await label.locator("input").boundingBox())!;
  expect(words[1], "the words take more than one line").toBeGreaterThan(checkbox.height * 2);
  expect(checkbox.width, "the checkbox keeps its size beside the wrapped words").toBeGreaterThan(10);
});

test("At the newest line, a code block's Wrap and Unwrap leave the block where it is", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 460 });
  await signInWithWorkspace(page, host);
  const conversationId = await startConversation(page);
  await host.stop();
  execFileSync("bun", [join(import.meta.dirname, "seed-events.ts"), join(host.dataDir, "state.sqlite"), conversationId, JSON.stringify(turn)]);
  await host.start();
  await reloadFromRestartedHost(page);

  const timeline = page.locator(".timeline");
  const lastBlock = page.locator(".message.agent").first().locator(".copyable-code").last();
  const distanceFromBottom = () => timeline.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);
  const topOfBlock = () => lastBlock.evaluate((element) => element.getBoundingClientRect().top);
  const heightOfBlock = () => lastBlock.evaluate((element) => element.getBoundingClientRect().height);
  await expect(lastBlock.locator("pre")).toContainText("console.log(loadBalancer.arn);");
  expect(await timeline.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(100);
  await expect.poll(distanceFromBottom).toBeLessThan(2);

  await lastBlock.hover({ position: { x: 8, y: 8 } });
  const [top, height] = [await topOfBlock(), await heightOfBlock()];
  await lastBlock.locator(".code-wrap").click();
  await expect(lastBlock.locator("pre")).toHaveAttribute("data-wrap", "wrap");
  expect(await heightOfBlock()).toBeGreaterThan(height + 60);
  expect(Math.abs((await topOfBlock()) - top), "the block's first line moved when it was wrapped").toBeLessThan(2);

  await lastBlock.hover({ position: { x: 8, y: 8 } });
  await lastBlock.locator(".code-wrap").click();
  await expect(lastBlock.locator("pre")).toHaveAttribute("data-wrap", "scroll");
  await expect.poll(distanceFromBottom).toBeLessThan(2);
  expect(Math.abs((await topOfBlock()) - top)).toBeLessThan(2);
});
