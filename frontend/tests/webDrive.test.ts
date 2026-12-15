import { test } from "node:test";
import assert from "node:assert/strict";
import { DriveSession } from "../src/web/drive.ts";

const namespace = "a".repeat(64);
const hash = "b".repeat(64);
/** The smallest authenticated request: it lists the shared edit files of one scope. */
const probe = (session: DriveSession) => session.sharedEditFiles(namespace);

test("tab grants survive reload without another prompt, keep Google's expiry, and clear on rejection or logout", async t => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window"), originalFetch = globalThis.fetch;
  const stored = new Map<string, string>(), prompts: string[] = [];
  let status = 200, requests = 0;
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    sessionStorage: { getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key) },
    get localStorage() { throw new Error("Bearer tokens must not enter localStorage"); },
    google: { accounts: { oauth2: {
      initTokenClient: (options: { callback: (response: object) => void }) => ({ requestAccessToken: ({ prompt }: { prompt: string }) => {
        prompts.push(prompt); options.callback({ access_token: "fixture-token", expires_in: 100 });
      } }),
    } } },
  } });
  globalThis.fetch = async () => { requests++; return status === 200 ? Response.json({ files: [] }) : new Response("", { status }); };
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
  });
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const session = new DriveSession(); await session.signIn();
  assert.equal(stored.size, 1);
  const [key, value] = [...stored][0];
  t.mock.timers.tick(50_000);
  const restored = new DriveSession();
  assert.equal(restored.hasValidToken(), true);
  assert.deepEqual(await probe(restored), []);
  assert.deepEqual(prompts, [""]);
  assert.equal(stored.get(key), value, "restoring a token never extends its deadline");
  t.mock.timers.tick(50_000);
  const expired = new DriveSession();
  await assert.rejects(probe(expired), /有効期限/);
  assert.equal(stored.size, 0); assert.equal(requests, 1);
  await expired.signIn({ selectAccount: true });
  assert.deepEqual(prompts, ["", "select_account"]);
  status = 401;
  await assert.rejects(probe(expired), /ログイン/);
  assert.equal(stored.size, 0); assert.equal(new DriveSession().hasValidToken(), false);
  await expired.signIn(); expired.signOut();
  assert.equal(stored.size, 0); assert.equal(new DriveSession().hasValidToken(), false);
});

test("unusable tab storage and invalid saved grants do not prevent manual login or cause Drive requests", async t => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window"), originalFetch = globalThis.fetch;
  const stored = new Map<string, string>();
  let blocked = false, writeBlocked = false, requests = 0;
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    get sessionStorage() {
      if (blocked) throw new DOMException("disabled", "SecurityError");
      return { getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => {
          if (writeBlocked) throw new DOMException("full", "QuotaExceededError");
          stored.set(key, value);
        }, removeItem: (key: string) => stored.delete(key) };
    },
    google: { accounts: { oauth2: {
      initTokenClient: (options: { callback: (response: object) => void }) => ({ requestAccessToken: () => options.callback({ access_token: "fixture", expires_in: 100 }) }),
    } } },
  } });
  globalThis.fetch = async () => { requests++; return Response.json({ files: [] }); };
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
  });
  await new DriveSession().signIn();
  const [key, value] = [...stored][0], saved = JSON.parse(value);
  for (const invalid of ["{broken", "null", JSON.stringify({ ...saved, clientId: "another-app" }),
    JSON.stringify({ ...saved, scope: "another-scope" }), JSON.stringify({ ...saved, expires: "forever" })]) {
    stored.set(key, invalid);
    await assert.rejects(probe(new DriveSession()), /ログイン/);
    assert.equal(stored.size, 0);
  }
  assert.equal(requests, 0);
  await new DriveSession().signIn();
  writeBlocked = true;
  const switched = new DriveSession(); await switched.signIn({ selectAccount: true });
  assert.equal(switched.hasValidToken(), true);
  assert.equal(stored.size, 0, "failed persistence must not restore the previous account");
  assert.equal(new DriveSession().hasValidToken(), false);
  blocked = true;
  const memoryOnly = new DriveSession(); await memoryOnly.signIn();
  assert.deepEqual(await probe(memoryOnly), []);
  assert.equal(new DriveSession().hasValidToken(), false);
  memoryOnly.signOut(); assert.equal(memoryOnly.hasValidToken(), false);
});

test("popup/consent/SDK failures can retry, and an expired grant makes no Drive request", async t => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window"), originalFetch = globalThis.fetch;
  let mode = "denied", calls = 0;
  Object.defineProperty(globalThis, "window", { configurable: true, value: { google: { accounts: { oauth2: {
    initTokenClient: (options: { callback: (response: object) => void; error_callback: () => void }) => ({ requestAccessToken: () => {
      if (mode === "denied") options.callback({ error: "access_denied", error_description: "private-description" });
      else if (mode === "popup") options.error_callback();
      else if (mode === "throw") throw new Error("private-description");
      else options.callback({ access_token: "fixture-token", expires_in: 1 });
    } }),
  } } } } });
  globalThis.fetch = async () => { calls++; return Response.json({ files: [] }); };
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
  });
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const session = new DriveSession();
  for (mode of ["denied", "popup", "throw"]) {
    await assert.rejects(session.signIn(), error => error instanceof Error && !error.message.includes("private-description"));
    await assert.rejects(probe(session), /ログイン/);
  }
  mode = "ok"; await session.signIn(); t.mock.timers.tick(1001);
  await assert.rejects(probe(session), /有効期限/); assert.equal(calls, 0);
  await session.signIn(); assert.deepEqual(await probe(session), []); assert.equal(calls, 1);
});

test("Drive HTTP errors are actionable without leaking response bodies, and the same session can retry", async t => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window"), originalFetch = globalThis.fetch;
  let status = 401;
  Object.defineProperty(globalThis, "window", { configurable: true, value: { google: { accounts: { oauth2: {
    initTokenClient: (options: { callback: (response: object) => void }) => ({ requestAccessToken: () => options.callback({ access_token: "fixture", expires_in: 100 }) }),
  } } } } });
  globalThis.fetch = async () => status === 200 ? Response.json({ files: [] }) : new Response("private-server-body", { status });
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
  });
  const session = new DriveSession(); await session.signIn();
  for (status of [401, 403, 429, 503]) {
    await session.signIn();
    await assert.rejects(probe(session), error => error instanceof Error
      && (status === 401 ? error.message.includes("ログイン") : error.message.includes(String(status)))
      && !error.message.includes("private-server-body"));
  }
  status = 200; assert.deepEqual(await probe(session), []);
});

test("Google connection can be cancelled or timed out, ignores late grants, and can be retried", async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const callbacks: ((response: object) => void)[] = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: { google: { accounts: { oauth2: {
    initTokenClient: (options: { callback: (response: object) => void }) => ({ requestAccessToken: () => { callbacks.push(options.callback); } }),
  } } } } });
  t.after(() => { if (original) Object.defineProperty(globalThis, "window", original); else Reflect.deleteProperty(globalThis, "window"); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const session = new DriveSession();
  const cancelled = assert.rejects(session.signIn(), /キャンセル/);
  session.cancelSignIn(); await cancelled;
  callbacks[0]({ access_token: "late-token", expires_in: 100 });
  await assert.rejects(probe(session), /ログイン/);
  const expired = assert.rejects(session.signIn(), /時間切れ/);
  t.mock.timers.tick(180_001); await expired;
  callbacks[1]({ access_token: "late-token", expires_in: 100 });
  await assert.rejects(probe(session), /ログイン/);
  const next = session.signIn(); callbacks[2]({ access_token: "valid-token", expires_in: 100 }); await next;
  const cancelledByLogout = assert.rejects(session.signIn(), /キャンセル/);
  session.signOut(); await cancelledByLogout;
  callbacks[3]({ access_token: "late-token", expires_in: 100 });
  await assert.rejects(probe(session), /ログイン/);
});

test("Drive body reads cannot cross logout and a stalled request has a bounded timeout", async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window"), originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "window", { configurable: true, value: { google: { accounts: { oauth2: {
    initTokenClient: (options: { callback: (response: object) => void }) => ({ requestAccessToken: () => options.callback({ access_token: "test", expires_in: 100 }) }),
  } } } } });
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (original) Object.defineProperty(globalThis, "window", original); else Reflect.deleteProperty(globalThis, "window");
  });
  let release = (_value: unknown) => {};
  const body = new Promise<unknown>(resolve => { release = resolve; });
  globalThis.fetch = async () => ({ ok: true, json: () => body } as Response);
  const session = new DriveSession(); await session.signIn();
  const cancelled = assert.rejects(session.annotation("file"), /ログイン状態/);
  await Promise.resolve(); session.signOut(); release({}); await cancelled;
  await session.signIn();
  globalThis.fetch = async (_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timedOut = assert.rejects(probe(session), /時間切れ/);
  t.mock.timers.tick(120_001); await timedOut; session.signOut();
});

test("Drive session uses bearer headers, pagination, integrity checks and logout", async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalFetch = globalThis.fetch;
  const calls: { url: string; auth: string | null }[] = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: { google: { accounts: { oauth2: {
    initTokenClient: (options: { callback: (response: object) => void }) => ({
      requestAccessToken: () => options.callback({ access_token: "private-token", expires_in: 100 }),
    }),
  } } } } });
  const resource = { version: 1 as const, id: "resource", mediaType: "text/plain",
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", byteLength: 3 };
  let expected = resource;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, auth: new Headers(init?.headers).get("Authorization") });
    if (url.includes("alt=media")) return new Response("abc");
    if (url.includes("size%2Cproperties") || url.includes("fields=size,properties")) return Response.json({ size: String(expected.byteLength),
      properties: { papeer: "edits-resource-v1", scope: namespace, sha256: expected.sha256 } });
    return Response.json(url.includes("pageToken=next") ? { files: [{ id: "second" }] }
      : { files: [{ id: "first" }], nextPageToken: "next" });
  };
  try {
    const session = new DriveSession();
    await session.signIn();
    assert.deepEqual((await probe(session)).map(f => f.id), ["first", "second"]);
    const read = () => session.sharedResource(namespace, expected, "blob");
    assert.equal(new TextDecoder().decode(await read()), "abc");
    expected = { ...resource, sha256: hash };
    await assert.rejects(read(), /一致/);
    expected = { ...resource, byteLength: 4 };
    await assert.rejects(read(), /完全/);
    assert.ok(calls.every(call => call.auth === "Bearer private-token" && !call.url.includes("private-token")));
    session.signOut();
    await assert.rejects(probe(session), /ログイン/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
