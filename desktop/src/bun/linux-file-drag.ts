import { cc, dlopen, type Pointer } from "bun:ffi";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileUrisForLinux } from "../core/file-drag.ts";

/**
 * Starts a native GTK3 file drag (`gtk_drag_begin_with_coordinates` with `text/uri-list`) on Linux's GTK main thread so
 * files dragged from a plugin view drop into Chrome, Firefox, Google Drive, Nautilus, or Slack.
 *
 * Follows `linux-spell-check.ts`: Electrobun runs GTK on the main thread and Bun on a worker thread, so this `-nostdlib`
 * C helper schedules all GTK/GDK calls through `g_idle_add` with zero JavaScript callbacks on the UI thread. It walks
 * the `GtkWindow*` container tree to locate the real `WebKitWebView` `GtkWidget*` (never touching Electrobun's C++
 * `webview.ptr` handle), caches the last primary button-press `GdkEvent*` per widget slot for Wayland serials, and
 * attaches the drag's URI vector directly to its `GdkDragContext` via `g_object_set_data_full` so overlapping drags
 * never clobber each other.
 */
const HELPER_SOURCE = `
typedef int gboolean;
typedef unsigned int guint;
typedef unsigned long gulong;
typedef void *gpointer;
typedef gboolean (*GSourceFunc)(gpointer);
typedef struct GList {
  gpointer data;
  struct GList *next;
  struct GList *prev;
} GList;

static guint (*p_idle_add)(GSourceFunc, gpointer);
static void *(*p_malloc0)(unsigned long);
static void (*p_free)(void *);
static char **(*p_strsplit)(const char *, const char *, int);
static void (*p_strfreev)(char **);
static void (*p_list_free)(GList *);

static gulong (*p_signal_connect_data)(void *, const char *, void *, void *, void *, int);
static gulong (*p_type_from_name)(const char *);
static gboolean (*p_type_check_is_a)(void *, gulong);
static void (*p_object_set_data_full)(void *, const char *, void *, void *);
static void *(*p_object_get_data)(void *, const char *);

static void *(*p_event_copy)(const void *);
static void (*p_event_free)(void *);
static gboolean (*p_event_get_button)(const void *, guint *);
static void *(*p_display_get_default)(void);
static void *(*p_display_get_default_seat)(void *);
static void *(*p_seat_get_pointer)(void *);
static void *(*p_window_get_device_position)(void *, void *, int *, int *, guint *);

static gulong (*p_container_get_type)(void);
static GList *(*p_container_get_children)(void *);
static void *(*p_widget_get_window)(void *);
static gboolean (*p_widget_get_realized)(void *);
static void *(*p_target_list_new)(const void *, guint);
static void (*p_target_list_add_uri_targets)(void *, guint);
static void (*p_target_list_unref)(void *);
static void *(*p_drag_begin_with_coordinates)(void *, void *, guint, int, void *, int, int);
static void (*p_drag_set_icon_name)(void *, const char *, int, int);
static gboolean (*p_selection_data_set_uris)(void *, char **);

#define MAX_WIDGETS 64

struct widget_slot {
  void *widget;
  void *owner_window;
  void *last_press;
  int is_webview;
};

static struct widget_slot g_slots[MAX_WIDGETS];

static int find_slot(void *widget) {
  for (int i = 0; i < MAX_WIDGETS; i++) {
    if (g_slots[i].widget == widget) return i;
  }
  return -1;
}

static void on_drag_data_get(void *widget, void *context, void *selection_data, guint info, guint time, void *user_data) {
  (void)widget; (void)info; (void)time; (void)user_data;
  char **uris = p_object_get_data(context, "mirador-drag-uris");
  if (uris) p_selection_data_set_uris(selection_data, uris);
}

static gboolean on_button_press(void *widget, void *event, void *user_data) {
  (void)user_data;
  guint button = 0;
  if (event && p_event_get_button(event, &button) && button == 1U) {
    int idx = find_slot(widget);
    if (idx >= 0) {
      if (g_slots[idx].last_press) p_event_free(g_slots[idx].last_press);
      g_slots[idx].last_press = p_event_copy(event);
    }
  }
  return 0; /* Keep propagating to WebKitGTK */
}

static void on_widget_destroy(void *widget, void *user_data) {
  (void)user_data;
  int idx = find_slot(widget);
  if (idx >= 0) {
    if (g_slots[idx].last_press) p_event_free(g_slots[idx].last_press);
    g_slots[idx].widget = (void *)0;
    g_slots[idx].owner_window = (void *)0;
    g_slots[idx].last_press = (void *)0;
    g_slots[idx].is_webview = 0;
  }
}

static int register_widget(void *widget, void *owner_window, int is_webview) {
  if (!widget) return 0;
  int existing = find_slot(widget);
  if (existing >= 0) {
    if (is_webview) g_slots[existing].is_webview = 1;
    return 1;
  }
  int slot = -1;
  for (int i = 0; i < MAX_WIDGETS; i++) {
    if (!g_slots[i].widget) { slot = i; break; }
  }
  if (slot < 0) return 0;
  g_slots[slot].widget = widget;
  g_slots[slot].owner_window = owner_window;
  g_slots[slot].last_press = (void *)0;
  g_slots[slot].is_webview = is_webview;
  p_signal_connect_data(widget, "button-press-event", (void *)on_button_press, (void *)0, (void *)0, 0);
  p_signal_connect_data(widget, "drag-data-get", (void *)on_drag_data_get, (void *)0, (void *)0, 0);
  p_signal_connect_data(widget, "destroy", (void *)on_widget_destroy, (void *)0, (void *)0, 0);
  return 1;
}

static void *find_webview_in(void *widget, gulong webview_type, gulong container_type) {
  if (!widget) return (void *)0;
  if (webview_type && p_type_check_is_a(widget, webview_type)) return widget;
  if (!container_type || !p_type_check_is_a(widget, container_type)) return (void *)0;
  GList *children = p_container_get_children(widget);
  void *found = (void *)0;
  for (GList *it = children; it && !found; it = it->next) {
    found = find_webview_in(it->data, webview_type, container_type);
  }
  if (children) p_list_free(children);
  return found;
}

static void register_window_tree(void *window) {
  if (!window) return;
  register_widget(window, window, 0);
  gulong webview_type = p_type_from_name("WebKitWebView");
  gulong container_type = p_container_get_type();
  void *webview = find_webview_in(window, webview_type, container_type);
  if (webview && webview != window) register_widget(webview, window, 1);
}

static int find_drag_slot(void *window) {
  /* Prefer the registered realized WebKitWebView child of this GtkWindow; fall back to the GtkWindow itself. */
  int win_slot = -1;
  for (int i = 0; i < MAX_WIDGETS; i++) {
    if (g_slots[i].owner_window != window || !g_slots[i].widget) continue;
    if (g_slots[i].is_webview && p_widget_get_realized(g_slots[i].widget)) return i;
    if (g_slots[i].widget == window && p_widget_get_realized(window)) win_slot = i;
  }
  return win_slot;
}

static gboolean run_prepare(gpointer data) {
  register_window_tree(data);
  return 0;
}

struct drag_job {
  void *window;
  char **uris;
  int icon_kind; /* 0 = file, 1 = folder, 2 = multiple */
};

static int primary_button_down(void *widget) {
  void *gdk_win = p_widget_get_window(widget);
  void *display = p_display_get_default();
  void *seat = display ? p_display_get_default_seat(display) : (void *)0;
  void *pointer = seat ? p_seat_get_pointer(seat) : (void *)0;
  if (!gdk_win || !pointer) return 1;
  int x = 0, y = 0;
  guint mask = 0;
  p_window_get_device_position(gdk_win, pointer, &x, &y, &mask);
  /* GDK_BUTTON1_MASK = 1 << 8 = 256 */
  return (mask & 256U) != 0;
}

static gboolean run_drag(gpointer data) {
  struct drag_job *job = data;
  int win_registered = find_slot(job->window) >= 0;
  if (!win_registered) {
    p_strfreev(job->uris);
    p_free(job);
    return 0;
  }
  /* If WebKitWebView was attached after prepare_window ran, pick it up now. */
  register_window_tree(job->window);
  int slot_idx = find_drag_slot(job->window);
  if (slot_idx < 0) {
    p_strfreev(job->uris);
    p_free(job);
    return 0;
  }
  void *widget = g_slots[slot_idx].widget;
  if (!primary_button_down(widget)) {
    p_strfreev(job->uris);
    p_free(job);
    return 0;
  }

  void *press_event = g_slots[slot_idx].last_press;
  if (!press_event) {
    int win_slot = find_slot(job->window);
    if (win_slot >= 0) press_event = g_slots[win_slot].last_press;
  }

  void *targets = p_target_list_new((void *)0, 0U);
  p_target_list_add_uri_targets(targets, 0U);
  /* GDK_ACTION_COPY (2) | GDK_ACTION_LINK (8) */
  void *ctx = p_drag_begin_with_coordinates(widget, targets, 2U | 8U, 1, press_event, -1, -1);
  p_target_list_unref(targets);

  if (ctx) {
    /* Attach URIs to the GdkDragContext itself so GTK owns their lifetime and concurrent drags stay isolated. */
    p_object_set_data_full(ctx, "mirador-drag-uris", job->uris, (void *)p_strfreev);
    const char *icon = job->icon_kind == 1 ? "folder" : (job->icon_kind == 2 ? "document-multiple" : "text-x-generic");
    p_drag_set_icon_name(ctx, icon, 0, 0);
  } else {
    p_strfreev(job->uris);
  }

  p_free(job);
  return 0;
}

void setup(
  void *idle_add, void *malloc0, void *gfree, void *strsplit, void *strfreev, void *list_free,
  void *signal_connect, void *type_from_name, void *type_check_is_a, void *obj_set_data_full, void *obj_get_data,
  void *event_copy, void *event_free, void *event_get_button,
  void *display_default, void *seat_default, void *seat_pointer, void *win_dev_pos,
  void *container_get_type, void *container_get_children,
  void *widget_window, void *widget_realized,
  void *tl_new, void *tl_add_uri, void *tl_unref,
  void *drag_begin, void *drag_set_icon, void *sel_set_uris
) {
  p_idle_add = idle_add; p_malloc0 = malloc0; p_free = gfree; p_strsplit = strsplit; p_strfreev = strfreev; p_list_free = list_free;
  p_signal_connect_data = signal_connect; p_type_from_name = type_from_name; p_type_check_is_a = type_check_is_a;
  p_object_set_data_full = obj_set_data_full; p_object_get_data = obj_get_data;
  p_event_copy = event_copy; p_event_free = event_free; p_event_get_button = event_get_button;
  p_display_get_default = display_default; p_display_get_default_seat = seat_default;
  p_seat_get_pointer = seat_pointer; p_window_get_device_position = win_dev_pos;
  p_container_get_type = container_get_type; p_container_get_children = container_get_children;
  p_widget_get_window = widget_window; p_widget_get_realized = widget_realized;
  p_target_list_new = tl_new; p_target_list_add_uri_targets = tl_add_uri; p_target_list_unref = tl_unref;
  p_drag_begin_with_coordinates = drag_begin; p_drag_set_icon_name = drag_set_icon;
  p_selection_data_set_uris = sel_set_uris;
}

int prepare_window(void *window) {
  if (!window) return 0;
  return p_idle_add(run_prepare, window) != 0U;
}

int schedule_drag(void *window, const char *uri_lines, int icon_kind) {
  if (!window || !uri_lines || uri_lines[0] == '\\0') return 0;
  struct drag_job *job = p_malloc0(sizeof *job);
  if (!job) return 0;
  job->window = window;
  job->uris = p_strsplit(uri_lines, "\\n", -1);
  job->icon_kind = icon_kind;
  if (p_idle_add(run_drag, job) == 0U) {
    p_strfreev(job->uris);
    p_free(job);
    return 0;
  }
  return 1;
}
`;

const pointerOnly = { args: [], returns: "void" } as const;
const addressOf = (symbol: unknown) => (symbol as { ptr: number }).ptr;

interface LinuxDragHelper {
  prepare(window: Pointer): number;
  schedule(window: Pointer, uriLines: Buffer, iconKind: number): number;
}

let helper: LinuxDragHelper | null | undefined;

function loadHelper(): LinuxDragHelper | null {
  if (helper !== undefined) return helper;
  if (process.platform !== "linux") return (helper = null);
  try {
    const glib = dlopen("libglib-2.0.so.0", {
      g_idle_add: pointerOnly,
      g_malloc0: pointerOnly,
      g_free: pointerOnly,
      g_strsplit: pointerOnly,
      g_strfreev: pointerOnly,
      g_list_free: pointerOnly,
    });
    const gobject = dlopen("libgobject-2.0.so.0", {
      g_signal_connect_data: pointerOnly,
      g_type_from_name: pointerOnly,
      g_type_check_instance_is_a: pointerOnly,
      g_object_set_data_full: pointerOnly,
      g_object_get_data: pointerOnly,
    });
    const gdk = dlopen("libgdk-3.so.0", {
      gdk_event_copy: pointerOnly,
      gdk_event_free: pointerOnly,
      gdk_event_get_button: pointerOnly,
      gdk_display_get_default: pointerOnly,
      gdk_display_get_default_seat: pointerOnly,
      gdk_seat_get_pointer: pointerOnly,
      gdk_window_get_device_position: pointerOnly,
    });
    const gtk = dlopen("libgtk-3.so.0", {
      gtk_container_get_type: pointerOnly,
      gtk_container_get_children: pointerOnly,
      gtk_widget_get_window: pointerOnly,
      gtk_widget_get_realized: pointerOnly,
      gtk_target_list_new: pointerOnly,
      gtk_target_list_add_uri_targets: pointerOnly,
      gtk_target_list_unref: pointerOnly,
      gtk_drag_begin_with_coordinates: pointerOnly,
      gtk_drag_set_icon_name: pointerOnly,
      gtk_selection_data_set_uris: pointerOnly,
    });

    const compile = () => {
      const dir = mkdtempSync(join(tmpdir(), "mirador-linux-drag-"));
      try {
        const source = join(dir, "linux-drag.c");
        writeFileSync(source, HELPER_SOURCE, { mode: 0o600 });
        return cc({
          source,
          flags: "-nostdlib",
          symbols: {
            setup: { args: Array(28).fill("ptr"), returns: "void" },
            prepare_window: { args: ["ptr"], returns: "i32" },
            schedule_drag: { args: ["ptr", "ptr", "i32"], returns: "i32" },
          },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const compiled = compile();

    const gl = glib.symbols;
    const go = gobject.symbols;
    const gd = gdk.symbols;
    const gt = gtk.symbols;
    compiled.symbols.setup(
      addressOf(gl.g_idle_add),
      addressOf(gl.g_malloc0),
      addressOf(gl.g_free),
      addressOf(gl.g_strsplit),
      addressOf(gl.g_strfreev),
      addressOf(gl.g_list_free),
      addressOf(go.g_signal_connect_data),
      addressOf(go.g_type_from_name),
      addressOf(go.g_type_check_instance_is_a),
      addressOf(go.g_object_set_data_full),
      addressOf(go.g_object_get_data),
      addressOf(gd.gdk_event_copy),
      addressOf(gd.gdk_event_free),
      addressOf(gd.gdk_event_get_button),
      addressOf(gd.gdk_display_get_default),
      addressOf(gd.gdk_display_get_default_seat),
      addressOf(gd.gdk_seat_get_pointer),
      addressOf(gd.gdk_window_get_device_position),
      addressOf(gt.gtk_container_get_type),
      addressOf(gt.gtk_container_get_children),
      addressOf(gt.gtk_widget_get_window),
      addressOf(gt.gtk_widget_get_realized),
      addressOf(gt.gtk_target_list_new),
      addressOf(gt.gtk_target_list_add_uri_targets),
      addressOf(gt.gtk_target_list_unref),
      addressOf(gt.gtk_drag_begin_with_coordinates),
      addressOf(gt.gtk_drag_set_icon_name),
      addressOf(gt.gtk_selection_data_set_uris),
    );

    helper = {
      prepare: (window) => compiled.symbols.prepare_window(window) as number,
      schedule: (window, uriLines, iconKind) => compiled.symbols.schedule_drag(window, uriLines, iconKind) as number,
    };
  } catch (error) {
    console.error("Linux native file drag unavailable:", error);
    helper = null;
  }
  return helper;
}

export function prepareLinuxFileDrag(windowPtr: Pointer | null): void {
  if (process.platform !== "linux" || !windowPtr) return;
  loadHelper()?.prepare(windowPtr);
}

function iconKindFor(paths: readonly string[]): number {
  if (paths.length > 1) return 2;
  try {
    return statSync(paths[0]!).isDirectory() ? 1 : 0;
  } catch {
    return 0;
  }
}

/** Exported for cross-platform compilation tests. */
export const LINUX_FILE_DRAG_C_SOURCE = HELPER_SOURCE;

export function startLinuxFileDrag(windowPtr: Pointer | null, paths: readonly string[]): boolean {
  if (process.platform !== "linux" || !windowPtr || paths.length === 0) return false;
  const loaded = loadHelper();
  if (!loaded) return false;
  const uriLines = Buffer.from(`${fileUrisForLinux(paths).join("\n")}\0`, "utf8");
  return loaded.schedule(windowPtr, uriLines, iconKindFor(paths)) !== 0;
}
