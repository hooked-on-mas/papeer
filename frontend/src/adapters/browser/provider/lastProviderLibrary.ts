/**
 * Which Drive library this device had open, so a reload or relaunch can return to it.
 * It holds a Drive file ID and an account digest only. No token or other credential
 * belongs here: bearer values stay in memory and the tab's sessionStorage.
 */
const KEY = 'papeer-google-last-library:v1';
export type LastProviderLibrary = Readonly<{ principal: string; library: string }>;

export function readLastLibrary(): LastProviderLibrary | null {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? 'null');
    return typeof value?.principal === 'string' && /^[0-9a-f]{64}$/.test(value.principal)
      && typeof value.library === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value.library)
      ? { principal: value.principal, library: value.library } : null;
  } catch { return null; }
}

export function writeLastLibrary({ principal, library }: LastProviderLibrary): void {
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify({ principal, library })); }
  catch { /* Without storage the user picks the library again. */ }
}

export function forgetLastLibrary(): void {
  try { globalThis.localStorage?.removeItem(KEY); }
  catch { /* Storage may be disabled. */ }
}
