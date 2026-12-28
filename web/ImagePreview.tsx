import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { t } from "./i18n/index.ts";
import { useClosesAsDialog } from "./desktop-close.ts";
import { distanceBetween, draggedBy, FITTED, fittedSize, largestScaleOf, zoomedAt, type PictureRoom, type PictureView, type Point } from "./image-zoom.ts";

/** How far a finger or the mouse strays in a tap or click that isn't a drag. */
const TAP_SLOP_PX = 8;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SCALE = 2.5;
const WHEEL_LINE_PX = 16;
/** A touchpad's pinch comes as wheel turns with Ctrl held, in far smaller steps than a wheel's own. */
const ZOOM_PER_PINCHED_PX = 0.01;
const ZOOM_PER_WHEEL_PX = 0.002;

const wheelFactor = ({ deltaY, deltaMode, ctrlKey }: WheelEvent) =>
  Math.exp(-deltaY * (deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE_PX : 1) * (ctrlKey ? ZOOM_PER_PINCHED_PX : ZOOM_PER_WHEEL_PX));

/** Two fingers, a double tap or the wheel enlarge the picture, and a drag moves it; a click or a tap that did neither closes it. */
function usePictureZoom(onClose: () => void) {
  const backdrop = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const [view, setView] = useState(FITTED);
  const pressed = useRef(new Map<number, Point>());
  const press = useRef({ start: { x: 0, y: 0 }, dragged: false, touch: false, secondTap: false });
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);

  const room = (): PictureRoom => {
    const { clientWidth, clientHeight } = backdrop.current!;
    const { naturalWidth, naturalHeight, offsetWidth, offsetHeight } = picture.current!;
    const natural = { width: naturalWidth, height: naturalHeight };
    const fitted = fittedSize(natural, { width: offsetWidth, height: offsetHeight });
    return { fitted, window: { width: clientWidth, height: clientHeight }, largestScale: largestScaleOf(natural, fitted) };
  };
  const change = (next: (view: PictureView, room: PictureRoom) => PictureView) => {
    const limits = room();
    setView((current) => next(current, limits));
  };
  const placeOf = ({ clientX, clientY }: { clientX: number; clientY: number }): Point => {
    const { left, top, width, height } = backdrop.current!.getBoundingClientRect();
    return { x: clientX - left - width / 2, y: clientY - top - height / 2 };
  };

  useEffect(() => {
    const node = backdrop.current!;
    // React listens to the wheel passively, where the browser's own zoom could not be kept from the page.
    const zoomByWheel = (event: WheelEvent) => {
      event.preventDefault();
      const at = placeOf(event);
      change((current, limits) => zoomedAt(current, at, wheelFactor(event), limits));
    };
    const fitAgain = () => setView(FITTED);
    node.addEventListener("wheel", zoomByWheel, { passive: false });
    window.addEventListener("resize", fitAgain);
    return () => {
      node.removeEventListener("wheel", zoomByWheel);
      window.removeEventListener("resize", fitAgain);
      clearTimeout(closing.current);
    };
  }, []);

  const lift = (event: PointerEvent) => void pressed.current.delete(event.pointerId);
  const handlers = {
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      if (event.button !== 0) return;
      const at = placeOf(event);
      if (pressed.current.size > 0) press.current.dragged = true;
      else {
        press.current = { start: at, dragged: false, touch: event.pointerType === "touch", secondTap: closing.current !== undefined };
        clearTimeout(closing.current);
        closing.current = undefined;
      }
      pressed.current.set(event.pointerId, at);
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove(event: PointerEvent) {
      if (!pressed.current.has(event.pointerId)) return;
      const before = [...pressed.current.values()];
      const at = placeOf(event);
      pressed.current.set(event.pointerId, at);
      const after = [...pressed.current.values()];
      if (distanceBetween(press.current.start, at) > TAP_SLOP_PX) press.current.dragged = true;
      if (press.current.dragged) change((current, limits) => draggedBy(current, before, after, limits));
    },
    onPointerUp: lift,
    onPointerCancel: lift,
    onClick(event: MouseEvent) {
      const { dragged, touch, secondTap } = press.current;
      if (dragged) return;
      if (!touch) return onClose();
      if (!secondTap) {
        closing.current = setTimeout(onClose, DOUBLE_TAP_MS);
        return;
      }
      const at = placeOf(event);
      change((current, limits) => (current.scale > 1 ? FITTED : zoomedAt(current, at, DOUBLE_TAP_SCALE, limits)));
    },
  };
  return { backdrop, picture, view, handlers };
}

/** The image as large as the window has room for, over the page, to zoom further into; a click anywhere or Esc closes it. */
function ImagePreview({ src, fillsWindow, onClose }: { src: string; fillsWindow: boolean; onClose: () => void }) {
  const { backdrop, picture, view, handlers } = usePictureZoom(onClose);
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", closeOnEscape, true);
    return () => window.removeEventListener("keydown", closeOnEscape, true);
  }, [onClose]);
  // Keys go to what has the focus, and one left in a canvas page's frame would never reach this window's Esc.
  useEffect(() => {
    const focusedBefore = document.activeElement;
    backdrop.current?.focus({ preventScroll: true });
    return () => {
      if (focusedBefore instanceof HTMLElement) focusedBefore.focus({ preventScroll: true });
    };
  }, []);
  useClosesAsDialog(() => {
    onClose();
    return true;
  });
  const enlarged = view.scale > 1;
  return (
    <div
      ref={backdrop}
      className={`modal-backdrop image-preview ${fillsWindow ? "fills-window" : ""} ${enlarged ? "enlarged" : ""}`}
      role="dialog"
      aria-label={t.canvas.imagePreview}
      tabIndex={-1}
      {...handlers}
    >
      <img ref={picture} src={src} alt="" draggable={false} style={enlarged ? { transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` } : undefined} />
    </div>
  );
}

/** `fillsWindow` also enlarges a picture smaller than the window, for one that is shown stretched where it is opened from. */
export function useImagePreview({ fillsWindow = false }: { fillsWindow?: boolean } = {}) {
  const [src, setSrc] = useState<string | null>(null);
  const preview = src && <ImagePreview src={src} fillsWindow={fillsWindow} onClose={() => setSrc(null)} />;
  return [preview, setSrc] as const;
}
