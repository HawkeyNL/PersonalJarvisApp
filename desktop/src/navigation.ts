// Desktop information architecture: the sidebar sections, the route behind
// every entry and the redirects from old paths. Pure data plus one builder,
// no .vue imports, so tests can load this file directly.
import type { RouteComponent, RouteRecordRaw } from "vue-router";
import type { IconName } from "./components/NavIcon.vue";

export type NavItem = {
  id: string;
  label: string;
  icon: IconName;
  /** Absent: the entry is not a link, only a hint. */
  path?: string;
  badge?: string;
  hint?: string;
};
/** A section without a label is a lone entry (Overview). */
export type NavSection = { label?: string; items: NavItem[] };

export const NAV: NavSection[] = [
  { items: [{ id: "overview", label: "Overview", icon: "home", path: "/" }] },
  { label: "Jarvis", items: [
    { id: "chat", label: "Chat", icon: "chat", path: "/chat" },
    { id: "memory", label: "Memory", icon: "memory", path: "/memory" },
    { id: "roadmaps", label: "Roadmaps", icon: "layers", path: "/roadmaps" },
    { id: "jobs", label: "Jobs", icon: "clock", path: "/jobs" },
  ] },
  { label: "Trading", items: [
    { id: "dashboard", label: "Dashboard", icon: "chart", path: "/trading" },
    { id: "stocks", label: "Stocks", icon: "stocks", path: "/trading/stocks" },
    { id: "crypto", label: "Crypto", icon: "wallet", path: "/trading/crypto" },
    { id: "memecoin", label: "Memecoin", icon: "coin", path: "/trading/memecoin" },
    { id: "copier", label: "Copy trading", icon: "repeat", path: "/trading/copier" },
    { id: "positions", label: "Positions", icon: "orders", path: "/trading/positions" },
  ] },
  { label: "Activity", items: [
    { id: "approvals", label: "Approvals", icon: "approve", path: "/approvals" },
    { id: "runs", label: "Runs", icon: "runs", path: "/runs" },
  ] },
  { label: "System", items: [
    { id: "health", label: "System health", icon: "health", path: "/health" },
    { id: "settings", label: "Settings", icon: "gear", path: "/settings" },
    { id: "devices", label: "Devices", icon: "monitor", path: "/devices" },
    // A separate app with root rights and its own sign-in; this app does no administration.
    { id: "core-admin", label: "Core Admin", icon: "server", badge: "Separate app",
      hint: "Core Admin is a separate app with its own sign-in." },
  ] },
];

export type View =
  | "home" | "overview" | "agents" | "integrations" | "health" | "memory" | "roadmaps" | "roadmap" | "jobs" | "job" | "jobrun"
  | "trading" | "desk" | "stocks" | "stock" | "positions" | "crypto" | "memecoin" | "memestrategies" | "memestrategy"
  | "memecopy" | "memecopywallet" | "copier" | "copiertrade" | "copieradd" | "copierchannel"
  | "tasks" | "context" | "settings";

/** One screen: its path, the view that renders it and the sidebar entry it highlights. */
export type Page = { path: string; name: string; view: View; nav?: string; props?: Record<string, string> };

export const PAGES: Page[] = [
  // Overview is the landing page. Chat keeps its route name "home"; its view
  // also holds the setup and sign-in forms (shellMode SETUP_PATH).
  { path: "/", name: "overview", view: "overview", nav: "overview" },
  { path: "/chat", name: "home", view: "home", nav: "chat" },
  { path: "/memory", name: "memory", view: "memory", nav: "memory" },
  // The owner's roadmaps (/v1/roadmaps); a roadmap opens on its own page.
  { path: "/roadmaps", name: "roadmaps", view: "roadmaps", nav: "roadmaps" },
  { path: "/roadmaps/:id([0-9a-fA-F-]{36})", name: "roadmap", view: "roadmap", nav: "roadmaps" },
  // Scheduled jobs (/v1/jobs); a job and a run report open on their own page.
  { path: "/jobs", name: "jobs", view: "jobs", nav: "jobs" },
  { path: "/jobs/:id([0-9a-fA-F-]{36})", name: "job", view: "job", nav: "jobs" },
  { path: "/jobs/runs/:id([0-9a-fA-F-]{36})", name: "job-run", view: "jobrun", nav: "jobs" },

  // Trading: the dashboard and the read-only IBKR screens (/v1/trading/*).
  { path: "/trading", name: "trading", view: "desk", nav: "dashboard" },
  { path: "/trading/stocks", name: "stocks", view: "stocks", nav: "stocks" },
  { path: "/trading/stocks/:conid(\\d+)", name: "stock", view: "stock", nav: "stocks" },
  { path: "/trading/positions", name: "positions", view: "positions", nav: "positions" },
  // Read-only crypto wallets (/v1/trading/crypto): public addresses only.
  { path: "/trading/crypto", name: "crypto", view: "crypto", nav: "crypto" },
  // Manual holdings and the IBKR status: one older view, tab driven by the path.
  { path: "/trading/holdings", name: "trading-holdings", view: "trading", nav: "dashboard" },
  { path: "/trading/ibkr", name: "trading-ibkr", view: "trading", nav: "dashboard" },
  // The memecoin PAPER trader (/v1/trading/meme/*); a simulation, no wallet.
  { path: "/trading/memecoin", name: "memecoin", view: "memecoin", nav: "memecoin" },
  { path: "/trading/memecoin/strategies", name: "meme-strategies", view: "memestrategies", nav: "memecoin" },
  // Core's strategy id rule; the view checks it again (routes match case-insensitively).
  { path: "/trading/memecoin/strategies/:id([a-z0-9-]+)", name: "meme-strategy", view: "memestrategy", nav: "memecoin" },
  { path: "/trading/memecoin/copy", name: "meme-copy", view: "memecopy", nav: "memecoin" },
  // A base58 address; the view checks it again (routes match case-insensitively).
  { path: "/trading/memecoin/copy/:address([1-9A-HJ-NP-Za-km-z]{32,44})", name: "meme-copy-wallet", view: "memecopywallet", nav: "memecoin" },
  // The signal copier (/v1/trading/copier): simulation and real money.
  { path: "/trading/copier", name: "copier", view: "copier", nav: "copier" },
  // The view checks both again (routes match case-insensitively).
  { path: "/trading/copier/trades/:environment(simulation|production)/:message(\\d{1,20})", name: "copier-trade", view: "copiertrade", nav: "copier" },
  { path: "/trading/copier/add", name: "copier-add", view: "copieradd", nav: "copier" },
  { path: "/trading/copier/:channel(\\d{1,20})", name: "copier-channel", view: "copierchannel", nav: "copier" },

  // Activity: approvals and runs share the Tasks view, opened on a different node.
  { path: "/approvals", name: "approvals", view: "tasks", nav: "approvals", props: { node: "waiting" } },
  { path: "/runs", name: "runs", view: "tasks", nav: "runs" },

  { path: "/health", name: "health", view: "health", nav: "health" },
  { path: "/settings", name: "settings", view: "settings", nav: "settings" },
  { path: "/devices", name: "devices", view: "context", nav: "devices",
    props: { title: "Devices", subtitle: "The apps linked to Jarvis" } },

  // Reached from the system status on the chat page; not in the sidebar.
  { path: "/agents", name: "agents", view: "agents" },
  { path: "/integrations", name: "integrations", view: "integrations" },
];

/** Old path → new path. Query and hash carry over (vue-router string redirects). */
export const REDIRECTS: Record<string, string> = {
  "/status": "/health",
  "/portfolio": "/trading/holdings",
  "/broker": "/trading/ibkr",
  "/tasks": "/runs",
  "/context": "/devices",
  // The chat page shows the conversation list.
  "/conversations": "/chat",
  // Overview's own path before it became the landing page.
  "/overview": "/",
};

/** aria-current for a sidebar entry, given the route's meta.nav. */
export const ariaCurrent = (itemId: string, nav: unknown) => (itemId === nav ? "page" : undefined);

export function buildRoutes(views: Record<View, RouteComponent>): RouteRecordRaw[] {
  return [
    ...PAGES.map(({ path, name, view, nav, props }): RouteRecordRaw =>
      ({ path, name, component: views[view], meta: { nav }, props: props ?? false })),
    ...Object.entries(REDIRECTS).map(([path, redirect]): RouteRecordRaw => ({ path, redirect })),
  ];
}
