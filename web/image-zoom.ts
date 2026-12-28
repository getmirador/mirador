export interface Size {
  width: number;
  height: number;
}

/** A place in the window, from its centre. */
export interface Point {
  x: number;
  y: number;
}

/** How far a picture is enlarged from fitting the window, and how far its centre is moved from the window's. */
export interface PictureView extends Point {
  scale: number;
}

/** What limits a view: the picture as it fits the window, the window, and the largest scale. */
export interface PictureRoom {
  fitted: Size;
  window: Size;
  largestScale: number;
}

export const FITTED: PictureView = { scale: 1, x: 0, y: 0 };

const LEAST_LARGEST_SCALE = 4;

/** The size `object-fit: contain` draws a picture at in its box. */
export function fittedSize(natural: Size, box: Size): Size {
  if (natural.width <= 0 || natural.height <= 0) return box;
  const scale = Math.min(box.width / natural.width, box.height / natural.height);
  return { width: natural.width * scale, height: natural.height * scale };
}

/** Far enough in to see a large picture at its own pixels, and to look closely at a small one. */
export const largestScaleOf = (natural: Size, fitted: Size) => Math.max(LEAST_LARGEST_SCALE, fitted.width > 0 ? natural.width / fitted.width : 0);

const between = (least: number, value: number, most: number) => Math.min(most, Math.max(least, value));

/** A picture larger than the window keeps the window covered; one that fits stays in its middle. */
function heldInWindow({ scale, x, y }: PictureView, { fitted, window }: PictureRoom): PictureView {
  const reachX = Math.max(0, (fitted.width * scale - window.width) / 2);
  const reachY = Math.max(0, (fitted.height * scale - window.height) / 2);
  return { scale, x: between(-reachX, x, reachX), y: between(-reachY, y, reachY) };
}

/** Enlarged by a factor, with what is at the point staying there. */
export function zoomedAt(view: PictureView, point: Point, factor: number, room: PictureRoom): PictureView {
  const scale = between(1, view.scale * factor, room.largestScale);
  const grown = scale / view.scale;
  return heldInWindow({ scale, x: point.x - (point.x - view.x) * grown, y: point.y - (point.y - view.y) * grown }, room);
}

const middleOf = (points: Point[]): Point => ({
  x: points.reduce((sum, { x }) => sum + x, 0) / points.length,
  y: points.reduce((sum, { y }) => sum + y, 0) / points.length,
});

export const distanceBetween = (one: Point, other: Point) => Math.hypot(one.x - other.x, one.y - other.y);

const spreadOf = ([first, second]: Point[]) => (first && second ? distanceBetween(first, second) : 0);

/** The view after the fingers on the picture moved: one drags it, two also enlarge it as they spread. */
export function draggedBy(view: PictureView, before: Point[], after: Point[], room: PictureRoom): PictureView {
  const [from, to] = [middleOf(before), middleOf(after)];
  const [spreadBefore, spreadAfter] = [spreadOf(before), spreadOf(after)];
  const zoomed = zoomedAt(view, from, spreadBefore > 0 && spreadAfter > 0 ? spreadAfter / spreadBefore : 1, room);
  return heldInWindow({ ...zoomed, x: zoomed.x + to.x - from.x, y: zoomed.y + to.y - from.y }, room);
}
