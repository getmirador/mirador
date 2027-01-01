import { CString, dlopen, FFIType, type Pointer } from "bun:ffi";

/** SMAppService.Status, in its raw values. */
export const MainAppStatus = { notRegistered: 0, enabled: 1, requiresApproval: 2, notFound: 3 } as const;
export type MainAppStatus = (typeof MainAppStatus)[keyof typeof MainAppStatus];

export interface MainAppService {
  status(): MainAppStatus;
  /** The status of a LaunchAgent an app put in place by itself, without SMAppService. */
  statusOfAgent(plistPath: string): MainAppStatus;
  register(): void;
  unregister(): void;
}

const LIBOBJC = "/usr/lib/libobjc.A.dylib";

/** objc_msgSend once for each shape of message sent, as a C function binds to one signature. */
const messageSender = <Args extends FFIType[], Returns extends FFIType>(args: Args, returns: Returns) =>
  dlopen(LIBOBJC, { objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, ...args], returns } }).symbols.objc_msgSend;

const openRuntime = () => {
  const objc = dlopen(LIBOBJC, {
    objc_getClass: { args: [FFIType.cstring], returns: FFIType.ptr },
    sel_registerName: { args: [FFIType.cstring], returns: FFIType.ptr },
  }).symbols;
  /** Opened only so that SMAppService is there to look up; the symbol is any of its exports. */
  dlopen("/System/Library/Frameworks/ServiceManagement.framework/ServiceManagement", { SMLoginItemSetEnabled: { args: [FFIType.ptr, FFIType.bool], returns: FFIType.bool } });
  const message = {
    returningObject: messageSender([], FFIType.ptr),
    returningInteger: messageSender([], FFIType.i64_fast),
    withArgumentReturningObject: messageSender([FFIType.ptr], FFIType.ptr),
    withArgumentReturningInteger: messageSender([FFIType.ptr], FFIType.i64_fast),
    withErrorOut: messageSender([FFIType.ptr], FFIType.bool),
  };
  const selector = (name: string) => objc.sel_registerName(Buffer.from(`${name}\0`))!;
  const objcClass = (name: string) => objc.objc_getClass(Buffer.from(`${name}\0`));
  return { message, selector, objcClass };
};

type Runtime = ReturnType<typeof openRuntime>;

function describeError(runtime: Runtime, error: Pointer | null) {
  if (error === null) return "no reason given";
  const description = runtime.message.returningObject(error, runtime.selector("localizedDescription"));
  const text = description && runtime.message.returningObject(description, runtime.selector("UTF8String"));
  return text ? new CString(text).toString() : "no reason given";
}

function fileUrl({ message, selector, objcClass }: Runtime, path: string) {
  const text = message.withArgumentReturningObject(objcClass("NSString"), selector("stringWithUTF8String:"), Buffer.from(`${path}\0`));
  return message.withArgumentReturningObject(objcClass("NSURL"), selector("fileURLWithPath:"), text);
}

export function mainAppService(): MainAppService | null {
  if (process.platform !== "darwin") return null;
  const runtime = openRuntime();
  const serviceClass = runtime.objcClass("SMAppService");
  if (serviceClass === null) return null;
  const service = runtime.message.returningObject(serviceClass, runtime.selector("mainAppService"))!;
  const call = (selectorName: string, action: string) => {
    const errorOut = new BigUint64Array(1);
    if (runtime.message.withErrorOut(service, runtime.selector(selectorName), errorOut)) return;
    throw new Error(`Could not ${action} Mirador's login item: ${describeError(runtime, errorOut[0] ? (Number(errorOut[0]) as Pointer) : null)}`);
  };
  return {
    status: () => runtime.message.returningInteger(service, runtime.selector("status")) as MainAppStatus,
    statusOfAgent: (plistPath) =>
      runtime.message.withArgumentReturningInteger(serviceClass, runtime.selector("statusForLegacyURL:"), fileUrl(runtime, plistPath)) as MainAppStatus,
    register: () => call("registerAndReturnError:", "add"),
    unregister: () => call("unregisterAndReturnError:", "remove"),
  };
}
