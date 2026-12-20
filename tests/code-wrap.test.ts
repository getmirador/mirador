import { afterEach, beforeEach, describe, expect, test } from "bun:test";

const hadStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let remembered: Map<string, string>;

beforeEach(() => {
  remembered = new Map();
  const localStorage = { getItem: (key: string) => remembered.get(key) ?? null, setItem: (key: string, value: string) => void remembered.set(key, value) };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });
});
afterEach(() => {
  if (hadStorage) Object.defineProperty(globalThis, "localStorage", hadStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

/** A fresh copy of the module, so it reads what this test remembered. */
const freshCodeWrap = () => import(`../web/code-wrap.ts?fresh=${Math.random()}`) as Promise<typeof import("../web/code-wrap.ts")>;

describe("wrapping long lines in code blocks", () => {
  test("is not remembered until chosen", async () => {
    const { setCodeWrap } = await freshCodeWrap();
    expect(remembered.has("mirador-code-wrap")).toBe(false);
    setCodeWrap("scroll");
    expect(remembered.get("mirador-code-wrap")).toBe("scroll");
  });

  test("switched on, is remembered for the next page", async () => {
    const { setCodeWrap } = await freshCodeWrap();
    setCodeWrap("wrap");
    expect(remembered.get("mirador-code-wrap")).toBe("wrap");
  });

  test("switched on and off again, is remembered as scrolling", async () => {
    const { setCodeWrap } = await freshCodeWrap();
    setCodeWrap("wrap");
    setCodeWrap("scroll");
    expect(remembered.get("mirador-code-wrap")).toBe("scroll");
  });
});

describe("a code block's own wrap button", () => {
  test("switches a scrolling block to wrapping and a wrapping block to scrolling", async () => {
    const { otherCodeWrap } = await freshCodeWrap();
    expect(otherCodeWrap("scroll")).toBe("wrap");
    expect(otherCodeWrap("wrap")).toBe("scroll");
  });

  test("leaves a block following the setting until its button is used", async () => {
    const { blockCodeWrap } = await freshCodeWrap();
    expect(blockCodeWrap(null, "scroll")).toBe("scroll");
    expect(blockCodeWrap(null, "wrap")).toBe("wrap");
  });

  test("gives a block its own choice over the setting, whichever way the setting is", async () => {
    const { blockCodeWrap } = await freshCodeWrap();
    expect(blockCodeWrap("wrap", "scroll")).toBe("wrap");
    expect(blockCodeWrap("scroll", "wrap")).toBe("scroll");
    expect(blockCodeWrap("wrap", "wrap")).toBe("wrap");
    expect(blockCodeWrap("scroll", "scroll")).toBe("scroll");
  });
});
