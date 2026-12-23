import { cc, dlopen, type Pointer } from "bun:ffi";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeWindowsPath, packNullSeparatedUtf16 } from "../core/file-drag.ts";

/**
 * Starts a native Windows OLE file drag (`SHDoDragDrop`) on the Electrobun window's own STA UI thread so files dragged
 * from a plugin view drop into Chrome, Edge, Google Drive, Slack, or Explorer with full shell drag visuals and
 * `CF_HDROP`. Uses `IShellItemArray::BindToHandler(BHID_DataObject)` first for rich Explorer drag previews and falls
 * back to a minimal `CF_HDROP` `IDataObject` for cross-drive/multi-folder selections.
 *
 * Electrobun runs Bun on a worker thread, so scheduling installs a one-shot `WH_GETMESSAGE` thread hook on the window's
 * UI thread under a Win32 `CRITICAL_SECTION` and wakes it with `PostMessageW(hwnd, WM_NULL, 0, 0)`; the hook unhooks
 * itself and starts a thread-level timer (`SetTimer(NULL, ...)`, which still fires even if `hwnd` closes during that
 * 1ms) so `SHDoDragDrop`'s modal loop runs cleanly at top-level `DispatchMessage` with zero JS callbacks on the UI
 * thread.
 */
const HELPER_SOURCE = `
typedef unsigned long long u64;
typedef long long i64;
typedef unsigned int u32;
typedef int i32;
typedef unsigned short u16;
typedef short i16;
typedef unsigned char u8;

typedef struct {
  u32 Data1;
  u16 Data2;
  u16 Data3;
  u8 Data4[8];
} WinGuid;

/* BHID_DataObject = {B8C0BD9F-ED24-455c-83E6-D5390C4FE8C4} */
static const WinGuid BHID_DATA_OBJECT = { 0xb8c0bd9fU, 0xed24, 0x455c, { 0x83, 0xe6, 0xd5, 0x39, 0x0c, 0x4f, 0xe8, 0xc4 } };
/* IID_IDataObject = {0000010E-0000-0000-C000-000000000046} */
static const WinGuid IID_IDATA_OBJECT = { 0x0000010eU, 0x0000, 0x0000, { 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46 } };
/* IID_IUnknown    = {00000000-0000-0000-C000-000000000046} */
static const WinGuid IID_IUNKNOWN     = { 0x00000000U, 0x0000, 0x0000, { 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46 } };

typedef struct {
  i32 (*QueryInterface)(void *self, const WinGuid *riid, void **ppv);
  u32 (*AddRef)(void *self);
  u32 (*Release)(void *self);
  i32 (*BindToHandler)(void *self, void *pbc, const WinGuid *bhid, const WinGuid *riid, void **ppv);
} IShellItemArrayVtbl;
typedef struct { IShellItemArrayVtbl *lpVtbl; } IShellItemArray;

typedef struct {
  i32 (*QueryInterface)(void *self, const WinGuid *riid, void **ppv);
  u32 (*AddRef)(void *self);
  u32 (*Release)(void *self);
} IUnknownVtbl;
typedef struct { IUnknownVtbl *lpVtbl; } IUnknownObj;

typedef struct {
  u32 pFiles;
  i32 pt_x;
  i32 pt_y;
  i32 fNC;
  i32 fWide;
} DropFilesHeader;

typedef struct {
  u16 cfFormat;
  u16 _pad0;
  u32 _pad1;
  void *ptd;
  u32 dwAspect;
  i32 lindex;
  u32 tymed;
  u32 _pad2;
} FormatEtc;

typedef struct {
  u32 tymed;
  u32 _pad0;
  void *hGlobal;
  void *pUnkForRelease;
} StgMedium;

typedef i64 (*HookProc)(i32 code, u64 wParam, i64 lParam);
typedef void (*TimerProc)(void *hwnd, u32 msg, u64 idEvent, u32 dwTime);

static i32 (*p_IsWindow)(void *);
static u32 (*p_GetWindowThreadProcessId)(void *, u32 *);
static void *(*p_SetWindowsHookExW)(i32, HookProc, void *, u32);
static i32 (*p_UnhookWindowsHookEx)(void *);
static i64 (*p_CallNextHookEx)(void *, i32, u64, i64);
static i32 (*p_PostMessageW)(void *, u32, u64, i64);
static u64 (*p_SetTimer)(void *, u64, u32, TimerProc);
static i32 (*p_KillTimer)(void *, u64);
static i16 (*p_GetAsyncKeyState)(i32);
static i32 (*p_GetSystemMetrics)(i32);
static i32 (*p_ReleaseCapture)(void);

static u32 (*p_GetCurrentThreadId)(void);
static void *(*p_GetProcessHeap)(void);
static void *(*p_HeapAlloc)(void *, u32, u64);
static i32 (*p_HeapFree)(void *, u32, void *);
static void *(*p_GlobalAlloc)(u32, u64);
static void *(*p_GlobalLock)(void *);
static i32 (*p_GlobalUnlock)(void *);
static void *(*p_GlobalFree)(void *);
static void (*p_InitCS)(void *);
static void (*p_EnterCS)(void *);
static void (*p_LeaveCS)(void *);

static i32 (*p_OleInitialize)(void *);
static void (*p_OleUninitialize)(void);

static void *(*p_ILCreateFromPathW)(const u16 *);
static void (*p_ILFree)(void *);
static i32 (*p_SHCreateShellItemArrayFromIDLists)(u32, const void **, void **);
static i32 (*p_SHDoDragDrop)(void *, void *, void *, u32, u32 *);
static i32 (*p_SHCreateStdEnumFmtEtc)(u32, const FormatEtc *, void **);

/* Win64 CRITICAL_SECTION is 40 bytes; 64 bytes of u64-aligned storage gives full acquire/release locking across threads. */
static u64 g_lock[8];
static u64 g_refLock[8];

static void copy_bytes(void *dst, const void *src, u64 n) {
  u8 *d = dst;
  const u8 *s = src;
  for (u64 i = 0; i < n; i++) d[i] = s[i];
}

static int guids_equal(const WinGuid *a, const WinGuid *b) {
  if (!a || !b) return 0;
  if (a->Data1 != b->Data1 || a->Data2 != b->Data2 || a->Data3 != b->Data3) return 0;
  for (int i = 0; i < 8; i++) if (a->Data4[i] != b->Data4[i]) return 0;
  return 1;
}

/* Minimal CF_HDROP IDataObject fallback when IShellItemArray::BindToHandler refuses cross-folder/cross-drive items. */
typedef struct HdropDataObject HdropDataObject;
typedef struct {
  i32 (*QueryInterface)(HdropDataObject *self, const WinGuid *riid, void **ppv);
  u32 (*AddRef)(HdropDataObject *self);
  u32 (*Release)(HdropDataObject *self);
  i32 (*GetData)(HdropDataObject *self, FormatEtc *fmt, StgMedium *med);
  i32 (*GetDataHere)(HdropDataObject *self, FormatEtc *fmt, StgMedium *med);
  i32 (*QueryGetData)(HdropDataObject *self, FormatEtc *fmt);
  i32 (*GetCanonicalFormatEtc)(HdropDataObject *self, FormatEtc *inFmt, FormatEtc *outFmt);
  i32 (*SetData)(HdropDataObject *self, FormatEtc *fmt, StgMedium *med, i32 release);
  i32 (*EnumFormatEtc)(HdropDataObject *self, u32 dir, void **ppenum);
  i32 (*DAdvise)(HdropDataObject *self, FormatEtc *fmt, u32 flags, void *sink, u32 *conn);
  i32 (*DUnadvise)(HdropDataObject *self, u32 conn);
  i32 (*EnumDAdvise)(HdropDataObject *self, void **ppenum);
} IDataObjectVtbl;

struct HdropDataObject {
  IDataObjectVtbl *lpVtbl;
  u32 refCount;
  u32 utf16Bytes;
  u8 *utf16Data;
};

static u32 hdrop_addref(HdropDataObject *self) {
  p_EnterCS(g_refLock);
  u32 next = ++self->refCount;
  p_LeaveCS(g_refLock);
  return next;
}
static i32 hdrop_qi(HdropDataObject *self, const WinGuid *riid, void **ppv) {
  if (!ppv) return (i32)0x80004003U; /* E_POINTER */
  if (guids_equal(riid, &IID_IUNKNOWN) || guids_equal(riid, &IID_IDATA_OBJECT)) {
    *ppv = self;
    hdrop_addref(self);
    return 0;
  }
  *ppv = (void *)0;
  return (i32)0x80004002U; /* E_NOINTERFACE */
}
static u32 hdrop_release(HdropDataObject *self) {
  p_EnterCS(g_refLock);
  u32 next = --self->refCount;
  p_LeaveCS(g_refLock);
  if (next == 0) {
    void *heap = p_GetProcessHeap();
    if (self->utf16Data) p_HeapFree(heap, 0, self->utf16Data);
    p_HeapFree(heap, 0, self);
  }
  return next;
}
static i32 hdrop_query(HdropDataObject *self, FormatEtc *fmt) {
  (void)self;
  if (!fmt) return (i32)0x80070057U;
  /* CF_HDROP = 15, DVASPECT_CONTENT = 1, TYMED_HGLOBAL = 1 */
  if (fmt->cfFormat == 15 && fmt->dwAspect == 1 && (fmt->tymed & 1U)) return 0;
  return (i32)0x80040064U; /* DV_E_FORMATETC */
}
static i32 hdrop_getdata(HdropDataObject *self, FormatEtc *fmt, StgMedium *med) {
  if (!med) return (i32)0x80004003U;
  i32 ok = hdrop_query(self, fmt);
  if (ok != 0) return ok;
  u64 total = sizeof(DropFilesHeader) + (u64)self->utf16Bytes;
  void *hmem = p_GlobalAlloc(0x0042U /* GMEM_MOVEABLE | GMEM_ZEROINIT */, total);
  if (!hmem) return (i32)0x8007000EU;
  u8 *ptr = p_GlobalLock(hmem);
  if (!ptr) { p_GlobalFree(hmem); return (i32)0x8007000EU; }
  DropFilesHeader *hdr = (DropFilesHeader *)ptr;
  hdr->pFiles = (u32)sizeof(DropFilesHeader);
  hdr->pt_x = 0;
  hdr->pt_y = 0;
  hdr->fNC = 0;
  hdr->fWide = 1;
  copy_bytes(ptr + sizeof(DropFilesHeader), self->utf16Data, (u64)self->utf16Bytes);
  p_GlobalUnlock(hmem);
  med->tymed = 1U;
  med->hGlobal = hmem;
  med->pUnkForRelease = (void *)0;
  return 0;
}
static i32 hdrop_notimpl1(HdropDataObject *s, FormatEtc *a, StgMedium *b) { (void)s;(void)a;(void)b; return (i32)0x80004001U; }
static i32 hdrop_canon(HdropDataObject *s, FormatEtc *a, FormatEtc *b) { (void)s;(void)a; if (b) b->ptd = (void *)0; return 0x00040130; }
static i32 hdrop_setdata(HdropDataObject *s, FormatEtc *a, StgMedium *b, i32 c) { (void)s;(void)a;(void)b;(void)c; return (i32)0x80004001U; }
static i32 hdrop_enum(HdropDataObject *s, u32 dir, void **ppenum) {
  (void)s;
  if (!ppenum) return (i32)0x80004003U;
  if (dir != 1U /* DATADIR_GET */) { *ppenum = (void *)0; return (i32)0x80004001U; }
  FormatEtc fmt;
  fmt.cfFormat = 15; fmt._pad0 = 0; fmt._pad1 = 0; fmt.ptd = (void *)0;
  fmt.dwAspect = 1U; fmt.lindex = -1; fmt.tymed = 1U; fmt._pad2 = 0;
  return p_SHCreateStdEnumFmtEtc(1U, &fmt, ppenum);
}
static i32 hdrop_dadvise(HdropDataObject *s, FormatEtc *a, u32 b, void *c, u32 *d) { (void)s;(void)a;(void)b;(void)c;(void)d; return (i32)0x80040003U; }
static i32 hdrop_dunadvise(HdropDataObject *s, u32 a) { (void)s;(void)a; return (i32)0x80040003U; }
static i32 hdrop_enumdadvise(HdropDataObject *s, void **a) { (void)s; if (a) *a = (void *)0; return (i32)0x80040003U; }

static IDataObjectVtbl g_hdropVtbl = {
  hdrop_qi, hdrop_addref, hdrop_release, hdrop_getdata, hdrop_notimpl1, hdrop_query,
  hdrop_canon, hdrop_setdata, hdrop_enum, hdrop_dadvise, hdrop_dunadvise, hdrop_enumdadvise
};

static void *create_hdrop_data_object(const u8 *utf16, u32 utf16Bytes) {
  void *heap = p_GetProcessHeap();
  HdropDataObject *obj = p_HeapAlloc(heap, 8U /* HEAP_ZERO_MEMORY */, sizeof(HdropDataObject));
  if (!obj) return (void *)0;
  u8 *copy = p_HeapAlloc(heap, 0, utf16Bytes);
  if (!copy) { p_HeapFree(heap, 0, obj); return (void *)0; }
  copy_bytes(copy, utf16, utf16Bytes);
  obj->lpVtbl = &g_hdropVtbl;
  obj->refCount = 1;
  obj->utf16Bytes = utf16Bytes;
  obj->utf16Data = copy;
  return obj;
}

struct drag_job {
  void *hwnd;
  u32 count;
  u32 utf16Bytes;
  u8 utf16[4];
};

static struct drag_job *g_pending = (struct drag_job *)0;
static void *g_hook = (void *)0;
static i32 g_dragging = 0;

static int primary_button_pressed(void) {
  /* SM_SWAPBUTTON = 23: VK_RBUTTON (2) when swapped for left-handed users, else VK_LBUTTON (1). */
  int vk = p_GetSystemMetrics(23) ? 2 : 1;
  return (p_GetAsyncKeyState(vk) & (i16)0x8000) != 0;
}

static void execute_drag_job(struct drag_job *job) {
  void *heap = p_GetProcessHeap();
  if (!job) return;
  p_EnterCS(g_lock);
  if (g_dragging) {
    p_LeaveCS(g_lock);
    p_HeapFree(heap, 0, job);
    return;
  }
  g_dragging = 1;
  p_LeaveCS(g_lock);

  if (!primary_button_pressed() || !p_IsWindow(job->hwnd)) goto finish;

  p_ReleaseCapture();
  i32 oleHr = p_OleInitialize((void *)0);
  int shouldUninit = (oleHr == 0 || oleHr == 1);

  void **pidls = p_HeapAlloc(heap, 8U, (u64)job->count * sizeof(void *));
  u32 pidlCount = 0;
  if (pidls) {
    const u16 *wide = (const u16 *)job->utf16;
    u32 maxChars = job->utf16Bytes / 2U;
    u32 pos = 0;
    for (u32 i = 0; i < job->count && pos < maxChars; i++) {
      const u16 *p = wide + pos;
      u32 len = 0;
      while (pos + len < maxChars && p[len] != 0) len++;
      pos += len + 1U;
      if (len == 0) continue;
      void *pidl = p_ILCreateFromPathW(p);
      if (pidl) pidls[pidlCount++] = pidl;
    }
  }

  IShellItemArray *itemArray = (IShellItemArray *)0;
  IUnknownObj *dataObj = (IUnknownObj *)0;
  if (pidlCount > 0 && p_SHCreateShellItemArrayFromIDLists(pidlCount, (const void **)pidls, (void **)&itemArray) == 0 && itemArray) {
    void *bound = (void *)0;
    if (itemArray->lpVtbl->BindToHandler(itemArray, (void *)0, &BHID_DATA_OBJECT, &IID_IDATA_OBJECT, &bound) == 0 && bound) {
      dataObj = (IUnknownObj *)bound;
    }
  }
  /* Fall back to CF_HDROP whenever BindToHandler declines (e.g. cross-drive or unusual path) as long as we have paths. */
  if (!dataObj && job->count > 0) {
    dataObj = (IUnknownObj *)create_hdrop_data_object(job->utf16, job->utf16Bytes);
  }
  if (dataObj) {
    u32 effect = 0;
    /* DROPEFFECT_COPY (1) | DROPEFFECT_LINK (4) */
    p_SHDoDragDrop(job->hwnd, dataObj, (void *)0, 1U | 4U, &effect);
    dataObj->lpVtbl->Release(dataObj);
  }
  if (itemArray) itemArray->lpVtbl->Release(itemArray);
  if (pidls) {
    for (u32 i = 0; i < pidlCount; i++) p_ILFree(pidls[i]);
    p_HeapFree(heap, 0, pidls);
  }
  if (shouldUninit) p_OleUninitialize();

finish:
  p_HeapFree(heap, 0, job);
  p_EnterCS(g_lock);
  g_dragging = 0;
  p_LeaveCS(g_lock);
}

static void on_drag_timer(void *hwnd, u32 msg, u64 idEvent, u32 dwTime) {
  (void)hwnd;
  (void)msg;
  (void)dwTime;
  p_KillTimer((void *)0, idEvent);
  p_EnterCS(g_lock);
  struct drag_job *job = g_pending;
  g_pending = (struct drag_job *)0;
  p_LeaveCS(g_lock);
  execute_drag_job(job);
}

static i64 on_get_message(i32 code, u64 wParam, i64 lParam) {
  if (code >= 0) {
    p_EnterCS(g_lock);
    void *hook = g_hook;
    struct drag_job *job = g_pending;
    if (hook) g_hook = (void *)0;
    p_LeaveCS(g_lock);

    if (hook) {
      p_UnhookWindowsHookEx(hook);
      /* Thread-level timer (hwnd = NULL) fires even if job->hwnd is destroyed during the 1ms window, preventing wedges. */
      if (job && p_SetTimer((void *)0, 0ULL, 1U, on_drag_timer) == 0ULL) {
        p_EnterCS(g_lock);
        if (g_pending == job) g_pending = (struct drag_job *)0;
        else job = (struct drag_job *)0;
        p_LeaveCS(g_lock);
        if (job) p_HeapFree(p_GetProcessHeap(), 0, job);
      }
    }
  }
  return p_CallNextHookEx((void *)0, code, wParam, lParam);
}

void setup(
  void *isWindow, void *getWinTid, void *setHook, void *unhook, void *callNext,
  void *postMsg, void *setTimer, void *killTimer, void *getAsyncKey, void *getSysMetrics, void *releaseCap,
  void *getCurTid, void *getHeap, void *heapAlloc, void *heapFree,
  void *globalAlloc, void *globalLock, void *globalUnlock, void *globalFree,
  void *initCS, void *enterCS, void *leaveCS,
  void *oleInit, void *oleUninit,
  void *ilCreate, void *ilFree, void *shCreateArray, void *shDoDragDrop, void *shCreateEnum
) {
  p_IsWindow = isWindow; p_GetWindowThreadProcessId = getWinTid; p_SetWindowsHookExW = setHook;
  p_UnhookWindowsHookEx = unhook; p_CallNextHookEx = callNext; p_PostMessageW = postMsg;
  p_SetTimer = setTimer; p_KillTimer = killTimer; p_GetAsyncKeyState = getAsyncKey; p_GetSystemMetrics = getSysMetrics; p_ReleaseCapture = releaseCap;
  p_GetCurrentThreadId = getCurTid; p_GetProcessHeap = getHeap; p_HeapAlloc = heapAlloc; p_HeapFree = heapFree;
  p_GlobalAlloc = globalAlloc; p_GlobalLock = globalLock; p_GlobalUnlock = globalUnlock; p_GlobalFree = globalFree;
  p_InitCS = initCS; p_EnterCS = enterCS; p_LeaveCS = leaveCS;
  p_OleInitialize = oleInit; p_OleUninitialize = oleUninit;
  p_ILCreateFromPathW = ilCreate; p_ILFree = ilFree; p_SHCreateShellItemArrayFromIDLists = shCreateArray;
  p_SHDoDragDrop = shDoDragDrop; p_SHCreateStdEnumFmtEtc = shCreateEnum;
  p_InitCS(g_lock);
  p_InitCS(g_refLock);
}

i32 schedule_drag(void *hwnd, const u8 *utf16, u32 utf16Bytes, u32 count) {
  if (!hwnd || !utf16 || utf16Bytes < 4U || count == 0U || !p_IsWindow(hwnd)) return 0;
  u32 uiTid = p_GetWindowThreadProcessId(hwnd, (u32 *)0);
  if (uiTid == 0U) return 0;
  void *heap = p_GetProcessHeap();
  struct drag_job *job = p_HeapAlloc(heap, 8U, sizeof(struct drag_job) + (u64)utf16Bytes);
  if (!job) return 0;
  job->hwnd = hwnd;
  job->count = count;
  job->utf16Bytes = utf16Bytes;
  copy_bytes(job->utf16, utf16, (u64)utf16Bytes);

  if (uiTid == p_GetCurrentThreadId()) {
    execute_drag_job(job);
    return 1;
  }

  p_EnterCS(g_lock);
  if (g_dragging || g_pending || g_hook) {
    p_LeaveCS(g_lock);
    p_HeapFree(heap, 0, job);
    return 0;
  }
  g_pending = job;
  /* WH_GETMESSAGE = 3; install while holding g_lock so on_get_message sees both g_pending and g_hook atomically. */
  void *hook = p_SetWindowsHookExW(3, on_get_message, (void *)0, uiTid);
  if (!hook) {
    g_pending = (struct drag_job *)0;
    p_LeaveCS(g_lock);
    p_HeapFree(heap, 0, job);
    return 0;
  }
  g_hook = hook;
  p_LeaveCS(g_lock);

  /* WM_NULL = 0: wakes the UI thread's message loop immediately so WH_GETMESSAGE runs. */
  if (!p_PostMessageW(hwnd, 0U, 0ULL, 0LL)) {
    p_EnterCS(g_lock);
    void *h = g_hook;
    g_hook = (void *)0;
    struct drag_job *stale = (g_pending == job) ? job : (struct drag_job *)0;
    if (stale) g_pending = (struct drag_job *)0;
    p_LeaveCS(g_lock);
    if (h) p_UnhookWindowsHookEx(h);
    if (stale) p_HeapFree(heap, 0, stale);
    return 0;
  }
  return 1;
}
`;

const pointerOnly = { args: [], returns: "void" } as const;
const addressOf = (symbol: unknown) => (symbol as { ptr: number }).ptr;

interface WindowsDragHelper {
  schedule(hwnd: Pointer, utf16: Buffer, utf16Bytes: number, count: number): number;
}

let helper: WindowsDragHelper | null | undefined;

function loadHelper(): WindowsDragHelper | null {
  if (helper !== undefined) return helper;
  if (process.platform !== "win32") return (helper = null);
  try {
    const user32 = dlopen("user32.dll", {
      IsWindow: pointerOnly,
      GetWindowThreadProcessId: pointerOnly,
      SetWindowsHookExW: pointerOnly,
      UnhookWindowsHookEx: pointerOnly,
      CallNextHookEx: pointerOnly,
      PostMessageW: pointerOnly,
      SetTimer: pointerOnly,
      KillTimer: pointerOnly,
      GetAsyncKeyState: pointerOnly,
      GetSystemMetrics: pointerOnly,
      ReleaseCapture: pointerOnly,
    });
    const kernel32 = dlopen("kernel32.dll", {
      GetCurrentThreadId: pointerOnly,
      GetProcessHeap: pointerOnly,
      HeapAlloc: pointerOnly,
      HeapFree: pointerOnly,
      GlobalAlloc: pointerOnly,
      GlobalLock: pointerOnly,
      GlobalUnlock: pointerOnly,
      GlobalFree: pointerOnly,
      InitializeCriticalSection: pointerOnly,
      EnterCriticalSection: pointerOnly,
      LeaveCriticalSection: pointerOnly,
    });
    const ole32 = dlopen("ole32.dll", {
      OleInitialize: pointerOnly,
      OleUninitialize: pointerOnly,
    });
    const shell32 = dlopen("shell32.dll", {
      ILCreateFromPathW: pointerOnly,
      ILFree: pointerOnly,
      SHCreateShellItemArrayFromIDLists: pointerOnly,
      SHDoDragDrop: pointerOnly,
      SHCreateStdEnumFmtEtc: pointerOnly,
    });

    const compile = () => {
      const dir = mkdtempSync(join(tmpdir(), "mirador-win-drag-"));
      try {
        const source = join(dir, "win-drag.c");
        writeFileSync(source, HELPER_SOURCE, { mode: 0o600 });
        return cc({
          source,
          flags: "-nostdlib",
          symbols: {
            setup: { args: Array(29).fill("ptr"), returns: "void" },
            schedule_drag: { args: ["ptr", "ptr", "u32", "u32"], returns: "i32" },
          },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const compiled = compile();

    const u = user32.symbols;
    const k = kernel32.symbols;
    const o = ole32.symbols;
    const sh = shell32.symbols;
    compiled.symbols.setup(
      addressOf(u.IsWindow),
      addressOf(u.GetWindowThreadProcessId),
      addressOf(u.SetWindowsHookExW),
      addressOf(u.UnhookWindowsHookEx),
      addressOf(u.CallNextHookEx),
      addressOf(u.PostMessageW),
      addressOf(u.SetTimer),
      addressOf(u.KillTimer),
      addressOf(u.GetAsyncKeyState),
      addressOf(u.GetSystemMetrics),
      addressOf(u.ReleaseCapture),
      addressOf(k.GetCurrentThreadId),
      addressOf(k.GetProcessHeap),
      addressOf(k.HeapAlloc),
      addressOf(k.HeapFree),
      addressOf(k.GlobalAlloc),
      addressOf(k.GlobalLock),
      addressOf(k.GlobalUnlock),
      addressOf(k.GlobalFree),
      addressOf(k.InitializeCriticalSection),
      addressOf(k.EnterCriticalSection),
      addressOf(k.LeaveCriticalSection),
      addressOf(o.OleInitialize),
      addressOf(o.OleUninitialize),
      addressOf(sh.ILCreateFromPathW),
      addressOf(sh.ILFree),
      addressOf(sh.SHCreateShellItemArrayFromIDLists),
      addressOf(sh.SHDoDragDrop),
      addressOf(sh.SHCreateStdEnumFmtEtc),
    );

    helper = {
      schedule: (hwnd, utf16, utf16Bytes, count) => compiled.symbols.schedule_drag(hwnd, utf16, utf16Bytes, count) as number,
    };
  } catch (error) {
    console.error("Windows native file drag unavailable:", error);
    helper = null;
  }
  return helper;
}

/** Exported for cross-platform compilation tests. */
export const WINDOWS_FILE_DRAG_C_SOURCE = HELPER_SOURCE;

export function startWindowsFileDrag(windowPtr: Pointer | null, paths: readonly string[]): boolean {
  if (process.platform !== "win32" || !windowPtr || paths.length === 0) return false;
  const loaded = loadHelper();
  if (!loaded) return false;
  const normalized = paths.map(normalizeWindowsPath);
  const utf16 = packNullSeparatedUtf16(normalized);
  return loaded.schedule(windowPtr, utf16, utf16.byteLength, normalized.length) !== 0;
}
