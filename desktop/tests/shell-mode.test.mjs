import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {createMemoryHistory, createRouter} from "vue-router";

import {PAGES, buildRoutes} from "../src/navigation.ts";
import {SETUP_PATH, landsOnOverview, latestWins, onboardingStep, shellGuard, shellMode} from "../src/shellMode.ts";

const VIEWS = ["home", "agents", "integrations", "health", "memory", "trading", "desk", "stocks", "stock", "positions", "memecoin", "memestrategies", "memestrategy", "memecopy", "memecopywallet", "tasks", "context", "settings", "overview"];
const stub = name => ({name, render: () => null});

function guardedRouter(read) {
  const router = createRouter({history: createMemoryHistory(), routes: buildRoutes(Object.fromEntries(VIEWS.map(v => [v, stub(v)])))});
  router.beforeEach(shellGuard(read));
  return router;
}
async function landsOn(read, path) {
  const router = guardedRouter(read);
  await router.push(path);
  return router.currentRoute.value.path;
}

test("the app shell needs a configured Home Node and a signed-in session", () => {
  assert.equal(shellMode({configured: false, authenticated: false}), "setup");
  // A leftover session without a Home Node is still setup.
  assert.equal(shellMode({configured: false, authenticated: true}), "setup");
  assert.equal(shellMode({configured: true, authenticated: false}), "signin");
  assert.equal(shellMode({configured: true, authenticated: true}), "app");
});

test("unknown or loading state fails closed", () => {
  assert.equal(shellMode(null), "setup");
  assert.equal(shellMode({configured: null, authenticated: true}), "setup");
  assert.equal(shellMode({configured: true, authenticated: null}), "signin");
});

test("before sign-in every app route leads to the setup and sign-in screen", async () => {
  const states = [
    {configured: false, authenticated: false},
    {configured: true, authenticated: false},
    {configured: null, authenticated: null},
  ];
  for (const state of states) {
    for (const page of PAGES) {
      const path = page.path.replace(":conid(\\d+)", "265598");
      assert.equal(await landsOn(async () => state, path), "/chat", `${JSON.stringify(state)} ${path}`);
    }
    // Old paths, unknown paths and deep links with a query go there too.
    for (const path of ["/", "/overview", "/status", "/nope", "/settings?section=Updates"]) {
      assert.equal(await landsOn(async () => state, path), "/chat", path);
    }
  }
});

test("an unreadable session counts as signed out", async () => {
  assert.equal(await landsOn(async () => { throw new Error("ipc down"); }, "/settings"), "/chat");
});

test("a signed-in session reaches every app route", async () => {
  const signedIn = async () => ({configured: true, authenticated: true});
  assert.equal(await landsOn(signedIn, "/settings"), "/settings");
  assert.equal(await landsOn(signedIn, "/trading/stocks/265598"), "/trading/stocks/265598");
  assert.equal(await landsOn(signedIn, "/status"), "/health");
  // Overview is the landing page once signed in.
  assert.equal(await landsOn(signedIn, "/"), "/");
});

test("the setup screen itself never waits on the session read", async () => {
  let reads = 0;
  // The setup and sign-in forms live in the Chat view.
  assert.equal(SETUP_PATH, "/chat");
  assert.equal(await landsOn(async () => { reads++; return null; }, "/chat"), "/chat");
  assert.equal(reads, 0);
});

test("a session read that resolves after sign-out cannot sign the shell back in", () => {
  let value = null;
  const writes = latestWins(v => { value = v; });
  const slowRead = writes.begin(); // started while still signed in
  const signOut = writes.begin();
  writes.apply(signOut, false);
  writes.apply(slowRead, true); // resolves late
  assert.equal(value, false);
  const freshRead = writes.begin();
  writes.apply(freshRead, true);
  assert.equal(value, true);
});

test("the shell renders navigation only in app mode and the router uses the guard", async () => {
  const app = await readFile(new URL("../src/App.vue", import.meta.url), "utf8");
  assert.match(app, /<AppSidebar v-if="mode === 'app'" \/>/);
  assert.match(app, /if \(!acceptsShortcuts\(mode\.value, locked\.value\)\) return;/);
  // The launch lock decides first; leaving the app closes the chat and goes back.
  const lock = await readFile(new URL("../src/lock.ts", import.meta.url), "utf8");
  assert.match(lock, /lockDecided\.value \? currentShellMode\.value : "signin"/);
  assert.match(app, /previous === "app"/);
  // Sign-out goes to the sign-in screen. Entering the app (a reload, a
  // renewed session) never moves the page; only Home's sign-in does.
  assert.match(app, /void router\.replace\(SETUP_PATH\);/);
  assert.doesNotMatch(app, /router\.(replace|push)\("\/"\)/);
  // Core status and the update link live in the sidebar, which only app mode renders.
  const sidebar = await readFile(new URL("../src/components/AppSidebar.vue", import.meta.url), "utf8");
  assert.match(sidebar, /<RouterLink v-if="updateLabel" v-slot="\{ href, navigate \}" to="\/settings" custom>/);
  // Home is the screen shown before sign-in: it has no Settings link.
  const home = await readFile(new URL("../src/views/Home.vue", import.meta.url), "utf8");
  assert.doesNotMatch(home, /to="'?\/settings/);
  const router = await readFile(new URL("../src/router/index.ts", import.meta.url), "utf8");
  assert.match(router, /router\.beforeEach\(shellGuard\(/);
});

test("onboarding step: the forms win, then the approval wait; otherwise no step", () => {
  const base = {backend: "ok", changingOrigin: false, accountMode: null, auth: "checking"};
  assert.equal(onboardingStep({...base, backend: "unconfigured"}), 0);
  assert.equal(onboardingStep({...base, changingOrigin: true, auth: "in"}), 0);
  assert.equal(onboardingStep({...base, changingOrigin: true, accountMode: "login"}), 0);
  assert.equal(onboardingStep({...base, accountMode: "login"}), 1);
  assert.equal(onboardingStep({...base, accountMode: "activate"}), 1);
  // The account form needs a reachable Home Node.
  assert.equal(onboardingStep({...base, accountMode: "login", backend: "fout"}), null);
  assert.equal(onboardingStep({...base, auth: "wachten"}), 2);
  assert.equal(onboardingStep({...base, auth: "wachten", backend: "fout"}), 2);
  for (const auth of ["checking", "in", "uit", "fout"]) assert.equal(onboardingStep({...base, auth}), null, auth);
  assert.equal(onboardingStep({...base, backend: "fout", auth: "fout"}), null);
});

test("only a sign-in the owner just did lands on Overview", async () => {
  // Submitted account form (login or activation) that signed in.
  for (const before of ["checking", "uit", "fout"]) assert.equal(landsOnOverview(before, "in", true), true, before);
  // This device's pairing approved on another device.
  assert.equal(landsOnOverview("wachten", "in", false), true);
  // A reload (checking → in), Core coming back or a renewed stale token stays on Chat.
  for (const before of ["checking", "uit", "fout"]) assert.equal(landsOnOverview(before, "in", false), false, before);
  assert.equal(landsOnOverview("in", "in", true), false);
  // A sign-in that failed or now waits for approval does not move.
  for (const next of ["uit", "fout", "wachten", "checking"]) assert.equal(landsOnOverview("uit", next, true), false, next);
  const home = await readFile(new URL("../src/views/Home.vue", import.meta.url), "utf8");
  assert.match(home, /const before = auth\.value;\n\s*await refreshAuth\(\);\n\s*if \(landsOnOverview\(before, auth\.value, true\)\) void router\.replace\("\/"\);/);
  assert.match(home, /watch\(auth, \(next, previous\) => \{ if \(landsOnOverview\(previous, next, false\)\) void router\.replace\("\/"\); \}\);/);
});
