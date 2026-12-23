import { cc, dlopen, type Pointer } from "bun:ffi";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packNullSeparatedUtf8 } from "../core/file-drag.ts";

/**
 * Starts a native AppKit `NSDraggingSession` on macOS's main thread so local files dragged from a plugin view (such as
 * Commander) drop into Chrome, Safari, Google Drive, Slack, Finder, or Mirador's own composer just like drags from
 * Finder. Electrobun runs Bun on a worker thread and AppKit requires main-thread execution plus struct-by-value calls
 * (`NSPoint`/`NSRect`), so this tiny `-nostdlib` C helper runs through `dispatch_async_f` on `_dispatch_main_q` with
 * zero JavaScript callbacks on the UI thread.
 */
const HELPER_SOURCE = `
typedef unsigned long size_t;
typedef unsigned long NSUInteger;
typedef long NSInteger;
typedef signed char BOOL;
typedef struct { double x; double y; } NSPoint;
typedef struct { double width; double height; } NSSize;
typedef struct { NSPoint origin; NSSize size; } NSRect;

void *memmove(void *dst, const void *src, size_t n) {
  unsigned char *d = dst;
  const unsigned char *s = src;
  if (d < s) {
    for (size_t i = 0; i < n; i++) d[i] = s[i];
  } else {
    for (size_t i = n; i > 0; i--) d[i - 1] = s[i - 1];
  }
  return dst;
}

static void *(*p_getClass)(const char *);
static void *(*p_sel)(const char *);
static void *p_msgSend;
static void *(*p_allocateClassPair)(void *, const char *, size_t);
static void (*p_registerClassPair)(void *);
static BOOL (*p_addMethod)(void *, void *, void *, const char *);
static void *(*p_poolPush)(void);
static void (*p_poolPop)(void *);
static void *(*p_retain)(void *);
static void (*p_release)(void *);
static void (*p_dispatch_async_f)(void *, void *, void (*)(void *));
static void *p_main_q;
static void *(*p_malloc)(size_t);
static void (*p_free)(void *);

static void *g_dragSource = (void *)0;

/* Outside the app, allow Copy + Generic (so Google Drive, browsers, and Finder copy/upload without moving workspace files).
 * Within the app, also allow Move so internal Commander pane-to-pane drags support move and copy. */
static NSUInteger drag_source_mask(void *self, void *cmd, void *session, NSInteger context) {
  (void)self;
  (void)cmd;
  (void)session;
  return context == 1 ? (1UL | 4UL | 16UL) : (1UL | 4UL);
}

static BOOL drag_ignore_modifiers(void *self, void *cmd, void *session) {
  (void)self;
  (void)cmd;
  (void)session;
  return 0;
}

static void ensure_drag_source(void) {
  if (g_dragSource) return;
  void *cls = p_getClass("MiradorFileDragSource");
  if (!cls) {
    void *nsObject = p_getClass("NSObject");
    if (!nsObject) return;
    cls = p_allocateClassPair(nsObject, "MiradorFileDragSource", 0);
    if (!cls) return;
    p_addMethod(cls, p_sel("draggingSession:sourceOperationMaskForDraggingContext:"), (void *)drag_source_mask, "Q@:@q");
    p_addMethod(cls, p_sel("ignoreModifierKeysForDraggingSession:"), (void *)drag_ignore_modifiers, "c@:@");
    p_registerClassPair(cls);
  }
  void *(*msg0)(void *, void *) = p_msgSend;
  g_dragSource = msg0(msg0(cls, p_sel("alloc")), p_sel("init"));
}

void setup(
  void *getClass,
  void *sel,
  void *msgSend,
  void *allocPair,
  void *regPair,
  void *addMethod,
  void *poolPush,
  void *poolPop,
  void *retain,
  void *release,
  void *dispatchAsyncF,
  void *mainQ,
  void *mallocFn,
  void *freeFn
) {
  p_getClass = getClass;
  p_sel = sel;
  p_msgSend = msgSend;
  p_allocateClassPair = allocPair;
  p_registerClassPair = regPair;
  p_addMethod = addMethod;
  p_poolPush = poolPush;
  p_poolPop = poolPop;
  p_retain = retain;
  p_release = release;
  p_dispatch_async_f = dispatchAsyncF;
  p_main_q = mainQ;
  p_malloc = mallocFn;
  p_free = freeFn;
}

struct drag_job {
  void *window;
  int count;
  size_t packed_len;
  char packed[1];
};

static void *build_items(NSPoint viewPt, const char *packed, size_t packed_len, int count, int *built_count) {
  void *(*msg0)(void *, void *) = p_msgSend;
  void *(*msg1)(void *, void *, void *) = p_msgSend;
  void *(*msg1s)(void *, void *, const char *) = p_msgSend;
  void *(*msg1u)(void *, void *, NSUInteger) = p_msgSend;
  void (*setSize)(void *, void *, NSSize) = p_msgSend;
  void (*setFrame)(void *, void *, NSRect, void *) = p_msgSend;

  void *items = msg1u(p_getClass("NSMutableArray"), p_sel("arrayWithCapacity:"), (NSUInteger)(count > 0 ? count : 1));
  if (!items) return (void *)0;
  void *ws = msg0(p_getClass("NSWorkspace"), p_sel("sharedWorkspace"));
  void *nsStringCls = p_getClass("NSString");
  void *nsUrlCls = p_getClass("NSURL");
  void *dragItemCls = p_getClass("NSDraggingItem");

  size_t pos = 0;
  int built = 0;
  void *reusedIcon = (void *)0;
  for (int i = 0; i < count && pos < packed_len; i++) {
    const char *path = packed + pos;
    size_t len = 0;
    while (pos + len < packed_len && path[len] != '\\0') len++;
    pos += len + 1;
    if (len == 0) continue;

    void *nsPath = msg1s(nsStringCls, p_sel("stringWithUTF8String:"), path);
    if (!nsPath) continue;
    void *url = msg1(nsUrlCls, p_sel("fileURLWithPath:"), nsPath);
    if (!url) continue;
    void *item = msg1(msg0(dragItemCls, p_sel("alloc")), p_sel("initWithPasteboardWriter:"), url);
    if (!item) continue;

    /* NSDraggingFormationPile only visibly stacks the top few icons; reuse one icon past the first 8 items to keep large drags snappy. */
    void *iconForItem = (void *)0;
    void *iconToRelease = (void *)0;
    if (built < 8 || !reusedIcon) {
      void *icon = ws ? msg1(ws, p_sel("iconForFile:"), nsPath) : (void *)0;
      void *iconCopy = icon ? msg0(icon, p_sel("copy")) : (void *)0;
      if (iconCopy) {
        NSSize sz = { 48.0, 48.0 };
        setSize(iconCopy, p_sel("setSize:"), sz);
        iconForItem = iconCopy;
        if (!reusedIcon) reusedIcon = iconCopy;
        else iconToRelease = iconCopy;
      } else {
        iconForItem = icon;
      }
    } else {
      iconForItem = reusedIcon;
    }
    double shift = (double)(built < 4 ? built : 3) * 4.0;
    NSRect frame = { { viewPt.x - 24.0 + shift, viewPt.y - 24.0 - shift }, { 48.0, 48.0 } };
    setFrame(item, p_sel("setDraggingFrame:contents:"), frame, iconForItem);
    msg1(items, p_sel("addObject:"), item);
    if (iconToRelease) p_release(iconToRelease);
    p_release(item);
    built++;
  }
  if (reusedIcon) p_release(reusedIcon);
  if (built_count) *built_count = built;
  return items;
}

static void run_drag_on_main(void *arg) {
  struct drag_job *job = arg;
  void *pool = p_poolPush();
  void *(*msg0)(void *, void *) = p_msgSend;
  NSUInteger (*msg0u)(void *, void *) = p_msgSend;
  NSInteger (*msg0i)(void *, void *) = p_msgSend;
  BOOL (*msg0b)(void *, void *) = p_msgSend;
  double (*msg0d)(void *, void *) = p_msgSend;
  NSPoint (*msg0pt)(void *, void *) = p_msgSend;
  NSPoint (*convFromScreen)(void *, void *, NSPoint) = p_msgSend;
  NSPoint (*convFromView)(void *, void *, NSPoint, void *) = p_msgSend;
  void *(*makeEvent)(void *, void *, NSUInteger, NSPoint, NSUInteger, double, NSInteger, void *, NSInteger, NSInteger, float) = p_msgSend;
  void *(*beginDrag)(void *, void *, void *, void *, void *) = p_msgSend;
  void (*setBool)(void *, void *, BOOL) = p_msgSend;
  void (*setInt)(void *, void *, NSInteger) = p_msgSend;

  void *nsEventCls = p_getClass("NSEvent");
  /* Bail out cleanly if the user already released the primary mouse button before IPC arrived. */
  if ((msg0u(nsEventCls, p_sel("pressedMouseButtons")) & 1UL) == 0) goto done;
  if (!job->window || !msg0b(job->window, p_sel("isVisible"))) goto done;
  void *view = msg0(job->window, p_sel("contentView"));
  if (!view) goto done;

  ensure_drag_source();
  if (!g_dragSource) goto done;

  NSPoint screenPt = msg0pt(nsEventCls, p_sel("mouseLocation"));
  NSPoint winPt = convFromScreen(job->window, p_sel("convertPointFromScreen:"), screenPt);
  NSPoint viewPt = convFromView(view, p_sel("convertPoint:fromView:"), winPt, (void *)0);

  void *app = msg0(p_getClass("NSApplication"), p_sel("sharedApplication"));
  void *cur = app ? msg0(app, p_sel("currentEvent")) : (void *)0;
  double ts = cur
    ? msg0d(cur, p_sel("timestamp"))
    : msg0d(msg0(p_getClass("NSProcessInfo"), p_sel("processInfo")), p_sel("systemUptime"));
  NSUInteger mods = msg0u(nsEventCls, p_sel("modifierFlags"));
  NSInteger winNum = msg0i(job->window, p_sel("windowNumber"));

  /* NSEventTypeLeftMouseDragged = 6 */
  void *dragEvent = makeEvent(
    nsEventCls,
    p_sel("mouseEventWithType:location:modifierFlags:timestamp:windowNumber:context:eventNumber:clickCount:pressure:"),
    6UL, winPt, mods, ts, winNum, (void *)0, 0L, 1L, 1.0f
  );
  if (!dragEvent) goto done;

  int built = 0;
  void *items = build_items(viewPt, job->packed, job->packed_len, job->count, &built);
  if (!items || built <= 0) goto done;

  void *session = beginDrag(view, p_sel("beginDraggingSessionWithItems:event:source:"), items, dragEvent, g_dragSource);
  if (session) {
    setBool(session, p_sel("setAnimatesToStartingPositionsOnCancelOrFail:"), 1);
    /* NSDraggingFormationPile = 2 */
    setInt(session, p_sel("setDraggingFormation:"), 2L);
  }

done:
  if (job->window) p_release(job->window);
  p_free(job);
  p_poolPop(pool);
}

int schedule_drag(void *window, const char *packed, int packed_len, int count) {
  if (!window || !packed || packed_len <= 0 || count <= 0) return 0;
  struct drag_job *job = p_malloc(sizeof(struct drag_job) + (size_t)packed_len);
  if (!job) return 0;
  p_retain(window);
  job->window = window;
  job->count = count;
  job->packed_len = (size_t)packed_len;
  memmove(job->packed, packed, (size_t)packed_len);
  job->packed[packed_len] = '\\0';
  p_dispatch_async_f(p_main_q, job, run_drag_on_main);
  return 1;
}

/* Exercises drag source class registration, item/icon building, and NSEvent synthesis for unit tests. */
int verify_items(const char *packed, int packed_len, int count) {
  if (!packed || packed_len <= 0 || count <= 0) return -1;
  void *pool = p_poolPush();
  ensure_drag_source();
  if (!g_dragSource) { p_poolPop(pool); return -2; }
  NSPoint pt = { 100.0, 100.0 };
  int built = 0;
  void *items = build_items(pt, packed, (size_t)packed_len, count, &built);
  void *(*makeEvent)(void *, void *, NSUInteger, NSPoint, NSUInteger, double, NSInteger, void *, NSInteger, NSInteger, float) = p_msgSend;
  void *ev = makeEvent(
    p_getClass("NSEvent"),
    p_sel("mouseEventWithType:location:modifierFlags:timestamp:windowNumber:context:eventNumber:clickCount:pressure:"),
    6UL, pt, 0UL, 0.0, 0L, (void *)0, 0L, 1L, 1.0f
  );
  int result = (items && ev) ? built : -3;
  p_poolPop(pool);
  return result;
}
`;

const pointerOnly = { args: [], returns: "void" } as const;
const addressOf = (symbol: unknown) => (symbol as { ptr: number }).ptr;

interface MacOSDragHelper {
  schedule(window: Pointer, packed: Buffer, packedLength: number, count: number): number;
  verify(packed: Buffer, packedLength: number, count: number): number;
}

let helper: MacOSDragHelper | null | undefined;

function loadHelper(): MacOSDragHelper | null {
  if (helper !== undefined) return helper;
  if (process.platform !== "darwin") return (helper = null);
  try {
    const libobjc = dlopen("/usr/lib/libobjc.A.dylib", {
      objc_getClass: pointerOnly,
      sel_registerName: pointerOnly,
      objc_msgSend: pointerOnly,
      objc_allocateClassPair: pointerOnly,
      objc_registerClassPair: pointerOnly,
      class_addMethod: pointerOnly,
      objc_autoreleasePoolPush: pointerOnly,
      objc_autoreleasePoolPop: pointerOnly,
      objc_retain: pointerOnly,
      objc_release: pointerOnly,
    });
    const libsys = dlopen("/usr/lib/libSystem.B.dylib", {
      dispatch_async_f: pointerOnly,
      _dispatch_main_q: pointerOnly,
      malloc: pointerOnly,
      free: pointerOnly,
    });
    // Ensure AppKit is loaded even outside an already-booted NSApplication (e.g. unit tests).
    dlopen("/System/Library/Frameworks/AppKit.framework/AppKit", { NSApplicationLoad: { args: [], returns: "bool" } });

    const compile = () => {
      const dir = mkdtempSync(join(tmpdir(), "mirador-macos-drag-"));
      try {
        const source = join(dir, "macos-drag.c");
        writeFileSync(source, HELPER_SOURCE, { mode: 0o600 });
        return cc({
          source,
          flags: "-nostdlib",
          symbols: {
            setup: { args: Array(14).fill("ptr"), returns: "void" },
            schedule_drag: { args: ["ptr", "ptr", "i32", "i32"], returns: "i32" },
            verify_items: { args: ["ptr", "i32", "i32"], returns: "i32" },
          },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const compiled = compile();

    const o = libobjc.symbols;
    const s = libsys.symbols;
    compiled.symbols.setup(
      addressOf(o.objc_getClass),
      addressOf(o.sel_registerName),
      addressOf(o.objc_msgSend),
      addressOf(o.objc_allocateClassPair),
      addressOf(o.objc_registerClassPair),
      addressOf(o.class_addMethod),
      addressOf(o.objc_autoreleasePoolPush),
      addressOf(o.objc_autoreleasePoolPop),
      addressOf(o.objc_retain),
      addressOf(o.objc_release),
      addressOf(s.dispatch_async_f),
      addressOf(s._dispatch_main_q),
      addressOf(s.malloc),
      addressOf(s.free),
    );

    helper = {
      schedule: (window, packed, packedLength, count) => compiled.symbols.schedule_drag(window, packed, packedLength, count) as number,
      verify: (packed, packedLength, count) => compiled.symbols.verify_items(packed, packedLength, count) as number,
    };
  } catch (error) {
    console.error("macOS native file drag unavailable:", error);
    helper = null;
  }
  return helper;
}

export function startMacOSFileDrag(windowPtr: Pointer | null, paths: readonly string[]): boolean {
  if (process.platform !== "darwin" || !windowPtr || paths.length === 0) return false;
  const loaded = loadHelper();
  if (!loaded) return false;
  const packed = packNullSeparatedUtf8(paths);
  return loaded.schedule(windowPtr, packed, packed.byteLength, paths.length) !== 0;
}

export function verifyMacOSFileDragHelper(paths: readonly string[]): number {
  const loaded = loadHelper();
  if (!loaded) return -100;
  const packed = packNullSeparatedUtf8(paths);
  return loaded.verify(packed, packed.byteLength, paths.length);
}
