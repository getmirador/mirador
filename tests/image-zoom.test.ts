import { describe, expect, test } from "bun:test";
import { draggedBy, FITTED, fittedSize, largestScaleOf, zoomedAt, type PictureRoom } from "../web/image-zoom.ts";

const phone = { width: 400, height: 800 };
/** A picture as wide as the phone and half as tall. */
const room: PictureRoom = { fitted: { width: 400, height: 400 }, window: phone, largestScale: 4 };

describe("a picture zoomed into", () => {
  test("fits its box whole, and can be enlarged to its own pixels, or four times when it has fewer", () => {
    expect(fittedSize({ width: 4000, height: 1000 }, phone)).toEqual({ width: 400, height: 100 });
    expect(fittedSize({ width: 40, height: 40 }, phone)).toEqual({ width: 400, height: 400 });
    expect(largestScaleOf({ width: 4000, height: 1000 }, { width: 400, height: 100 })).toBe(10);
    expect(largestScaleOf({ width: 40, height: 40 }, { width: 400, height: 400 })).toBe(4);
  });

  test("one that never loaded, with no size of its own, keeps its box's", () => {
    expect(fittedSize({ width: 0, height: 0 }, phone)).toEqual(phone);
    expect(largestScaleOf({ width: 0, height: 0 }, { width: 0, height: 0 })).toBe(4);
  });

  test("keeps what is at the point there", () => {
    const point = { x: 100, y: 50 };
    const view = zoomedAt(zoomedAt(FITTED, { x: 0, y: 0 }, 3, room), point, 4 / 3, room);
    expect(view.scale).toBeCloseTo(4);
    expect(view.x).toBeCloseTo(100 - 100 * (4 / 3));
    expect(view.y).toBeCloseTo(50 - 50 * (4 / 3));
  });

  test("goes no smaller than fitting the window, back in its middle, and no larger than the largest scale", () => {
    const enlarged = zoomedAt(FITTED, { x: 150, y: 0 }, 100, room);
    expect(enlarged.scale).toBe(4);
    const fitted = zoomedAt(enlarged, { x: -150, y: 0 }, 0.001, room);
    expect(fitted.scale).toBe(1);
    expect(fitted.x).toBeCloseTo(0);
    expect(fitted.y).toBeCloseTo(0);
  });
});

describe("fingers on the picture", () => {
  test("one drags an enlarged picture as far as its edge, and one that fits stays", () => {
    const enlarged = { scale: 2, x: 0, y: 0 };
    expect(draggedBy(enlarged, [{ x: 0, y: 0 }], [{ x: 30, y: 10 }], room)).toEqual({ scale: 2, x: 30, y: 0 });
    expect(draggedBy(enlarged, [{ x: 0, y: 0 }], [{ x: 900, y: 0 }], room).x).toBe(200);
    expect(draggedBy(FITTED, [{ x: 0, y: 0 }], [{ x: 90, y: 90 }], room)).toEqual(FITTED);
  });

  test("two enlarge it as they spread, and drag it as they move together", () => {
    const spread = draggedBy(FITTED, [{ x: -50, y: 0 }, { x: 50, y: 0 }], [{ x: -100, y: 0 }, { x: 100, y: 0 }], room);
    expect(spread).toEqual({ scale: 2, x: 0, y: 0 });
    const together = draggedBy(spread, [{ x: -100, y: 0 }, { x: 100, y: 0 }], [{ x: -60, y: 0 }, { x: 140, y: 0 }], room);
    expect(together).toEqual({ scale: 2, x: 40, y: 0 });
  });
});
