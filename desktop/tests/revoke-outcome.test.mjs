// Runs the real src/auth.ts against a mock native side: what a signed account
// approval does for each answer, and what stays on this device.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test, { before } from "node:test";
import { build } from "vite";

let auth;
let core; // the answer to the approval: { status, body }, or a string the native side throws
let calls;
const signed = { refuse: null, keep: false };

globalThis.window ??= globalThis;
globalThis.__revokeInvoke = async (command, args) => {
  calls.push(command === "auth_request" ? `${args.method} ${args.path}` : command);
  if (command === "device_info") return { platform: "macos" };
  if (command === "auth_status") return { authenticated: true, has_key: true, device_id: "m1" };
  if (command === "auth_sign_account_approval") {
    if (signed.refuse) throw signed.refuse;
    return "ab";
  }
  if (command === "auth_logout" && signed.keep) throw "the keychain is locked";
  if (command !== "auth_request") return null;
  const request = { request_id: "r", user_id: "u", device_id: "m1", nonce: "n", expires_at: 9 };
  if (args.path.endsWith("/revoke-request")) return { status: 200, body: { ...request, action: "device-revoke", target: args.path.split("/")[3] } };
  if (args.path.endsWith("/password/requests")) return { status: 200, body: { ...request, action: "password-set", target: "u" } };
  if (typeof core === "string") throw core;
  return core;
};

before(async () => {
  const entry = fileURLToPath(new URL("../src/auth.ts", import.meta.url));
  const native = {
    name: "mock-native",
    enforce: "pre",
    resolveId: (id) => (id === "@tauri-apps/api/core" ? "\0native" : null),
    load: (id) => (id === "\0native" ? "export const invoke = (c, a) => globalThis.__revokeInvoke(c, a); export class Channel {} export const isTauri = () => true;" : null),
  };
  const out = await build({
    configFile: false, logLevel: "silent", plugins: [native], ssr: { noExternal: true },
    build: { ssr: entry, write: false, minify: false, rollupOptions: { output: { codeSplitting: false } } },
  });
  const { code } = [out].flat()[0].output[0];
  auth = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
});

const outcome = async (run, answer) => {
  core = answer;
  calls = [];
  try { return { value: await run() }; } catch (error) { return { error }; }
};
const isUnknown = (error) => error?.constructor.name.startsWith("OutcomeUnknownError");
const UNKNOWN = [
  { status: 503, body: { error: "x" } }, { status: 502, body: null }, { status: 500, body: null }, { status: 504, body: null },
  { status: 200, body: { status: "pending" } }, { status: 200, body: null }, { status: 202, body: {} }, { status: 200, body: [] },
  "Home Node response is not valid JSON", "Home Node response is invalid", "Home Node is unreachable",
];

test("a revoke is done only when Core says completed; only a 4xx refuses it", async () => {
  assert.deepEqual(await outcome(() => auth.revokeDevice("p1"), { status: 200, body: { status: "completed" } }), { value: null });
  assert.deepEqual(await outcome(() => auth.revokeDevice("p1"), { status: 200, body: { status: "completed", warning: "check it" } }), { value: "check it" });
  for (const answer of UNKNOWN) {
    const { error } = await outcome(() => auth.revokeDevice("p1"), answer);
    assert.ok(isUnknown(error), `${JSON.stringify(answer)}: ${error}`);
  }
  for (const status of [400, 401, 404, 409]) {
    const { error } = await outcome(() => auth.revokeDevice("p1"), { status, body: null });
    assert.equal(error?.status, status);
  }
  signed.refuse = "Touch ID was cancelled";
  const { error } = await outcome(() => auth.revokeDevice("p1"), { status: 200, body: { status: "completed" } });
  signed.refuse = null;
  assert.equal(error, "Touch ID was cancelled");
});

test("unlinking this Mac erases its key only after a completed revoke", async () => {
  for (const answer of [...UNKNOWN, { status: 409, body: null }]) {
    const { error } = await outcome(() => auth.deregisterDevice(), answer);
    assert.ok(error, JSON.stringify(answer));
    assert.ok(calls.some((call) => call.endsWith("/approve")));
    assert.ok(!calls.includes("auth_reset"), JSON.stringify(answer));
  }
  assert.deepEqual(await outcome(() => auth.deregisterDevice(), { status: 200, body: { status: "completed" } }), { value: null });
  assert.ok(calls.includes("auth_reset"));
});

test("the password change still takes any 2xx as done and keeps Core's status", async () => {
  const change = () => auth.setAccountPassword("fixture new password only", "fixture old password only");
  for (const body of [{ status: "completed" }, { status: "pending" }, null]) {
    assert.deepEqual(await outcome(change, { status: 200, body }), { value: undefined });
  }
  signed.keep = true;
  assert.deepEqual(await outcome(change, { status: 200, body: null }), { value: undefined }, "a local failure after Core's answer");
  signed.keep = false;
  for (const status of [401, 409, 502, 503]) {
    const { error } = await outcome(change, { status, body: null });
    assert.equal(error?.status, status);
  }
});
