import type { DeviceCopyMemory } from '../../../features/bootstrap/bootstrapPorts.ts';

/** Which Drive library to open from this device when Google cannot be reached at launch. An activation ID only. */
const KEY = 'papeer.last-device-copy:v1';
export const lastDeviceCopy: DeviceCopyMemory = Object.freeze({
  read() {
    try { const value = globalThis.localStorage?.getItem(KEY) ?? null; return value && /^[0-9a-f-]{36}$/.test(value) ? value : null; }
    catch { return null; }
  },
  write(requestId: string | null) {
    try { if (requestId) globalThis.localStorage?.setItem(KEY, requestId); else globalThis.localStorage?.removeItem(KEY); }
    catch { /* Without storage the user picks the library again. */ }
  },
});
