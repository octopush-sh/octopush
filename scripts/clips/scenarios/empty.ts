// `empty` — a fresh install: no projects, signed out, free plan, nothing configured.
import type { Scenario } from "./types";
import type { AuthStatus, Connections, Entitlement } from "../../../src/lib/ipc";
import type { AppSettings, PerfStats, SyncPrefs, TokenReport } from "../../../src/lib/types";
import type { ProjectTemplateCard } from "../../../src/lib/projectTemplate";
import { ATELIER, BUILTIN_THEMES } from "./shared";

const MB = 1024 * 1024;

/** What first-run detection finds on this demo Mac (#1319): Claude Code
 *  installed, nothing else, no key anywhere. */
const CONNECTIONS: Connections = {
  providers: [
    {
      provider: "claude",
      label: "Claude",
      other: false,
      candidates: [
        { id: "claude-code", state: "detected", detail: "2.1.330", source: "cli", foundBy: "claude --version", unattendedCapable: false, updateTo: null, timedOut: false, models: null },
        { id: "anthropic-key", state: "absent", detail: null, source: null, foundBy: null, unattendedCapable: true, updateTo: null, timedOut: false, models: null },
      ],
    },
    {
      provider: "openai",
      label: "OpenAI",
      other: false,
      candidates: [
        { id: "codex", state: "absent", detail: null, source: null, foundBy: "codex --version", unattendedCapable: false, updateTo: null, timedOut: false, models: null },
        { id: "openai-key", state: "absent", detail: null, source: null, foundBy: null, unattendedCapable: true, updateTo: null, timedOut: false, models: null },
      ],
    },
    {
      provider: "ollama",
      label: "Ollama",
      other: true,
      candidates: [
        { id: "ollama", state: "absent", detail: null, source: null, foundBy: "GET http://localhost:11434/api/tags", unattendedCapable: true, updateTo: null, timedOut: false, models: null },
      ],
    },
    {
      provider: "deepseek",
      label: "DeepSeek",
      other: true,
      candidates: [
        { id: "deepseek-key", state: "absent", detail: null, source: null, foundBy: null, unattendedCapable: true, updateTo: null, timedOut: false, models: null },
      ],
    },
    {
      provider: "compatible",
      label: "OpenAI-compatible",
      other: true,
      candidates: [
        { id: "compatible", state: "absent", detail: null, source: null, foundBy: null, unattendedCapable: true, updateTo: null, timedOut: false, models: null },
      ],
    },
  ],
  active: null,
  git: "found",
};

/** The bundled templates (#1320) as this demo Mac reads them: Node.js is
 *  installed, Go and Rust aren't, so every template can be chosen. */
const variant = (needs: string[], previewKind: "page" | "server" | "output", ready = true) => ({ needs, ready, previewKind });
const TEMPLATES = [
  { id: "landing-page", lead: "A landing page for ", name: "Landing page", endsWith: "a page you can open", question: "What is the page for?", sampleSubject: "a neighbourhood bakery", icon: "panel-top", variants: [variant([], "page")], ready: true, needsLine: null },
  { id: "cli-tool", lead: "A small CLI to ", name: "CLI tool", endsWith: "its help, run for you", question: "What should the tool do?", sampleSubject: "tally the lines, words and characters of a text file", icon: "square-terminal", variants: [variant(["node"], "output"), variant(["go"], "output", false), variant(["cargo"], "output", false)], ready: true, needsLine: "needs Node.js, Go or Rust" },
  { id: "rest-api", lead: "A small REST API for ", name: "REST API", endsWith: "a local server you can call", question: "What does the API serve?", sampleSubject: "a reading list: books with a title, an author and a status", icon: "server", variants: [variant(["node"], "server")], ready: true, needsLine: "needs Node.js" },
  { id: "data-script", lead: "A script that reads the sample data and reports ", name: "Data script", endsWith: "a report from sample data", question: "What should the report show?", sampleSubject: "sales by category and by month, and the best-selling product", icon: "table", variants: [variant(["node"], "output")], ready: true, needsLine: "needs Node.js" },
] satisfies ProjectTemplateCard[];

export const empty: Scenario = {
  name: "empty",
  description: "Fresh install — no projects, signed out, free plan.",
  commands: {
    get_theme: ATELIER,
    list_themes: BUILTIN_THEMES,
    list_recent_projects: [],
    list_closed_projects: [],
    get_settings: { providerKeys: {}, providerBaseUrls: {}, gitCredentials: {} } satisfies AppSettings,
    unreadable_settings_path: null,
    auth_status: { signedIn: false, email: null, name: null } satisfies AuthStatus,
    auth_refresh: { signedIn: false, email: null, name: null } satisfies AuthStatus,
    detect_editors: [],
    get_entitlement: { plan: "free", features: [], directRunsPerMonth: 5 } satisfies Entitlement,
    direct_run_usage: { used: 0, limit: 5, remaining: 5 },
    get_sync_prefs: { historySync: false, librarySync: false } satisfies SyncPrefs,
    has_ever_started_run: false,
    list_providers: [],
    detect_connections: CONNECTIONS,
    list_project_templates: TEMPLATES,
    list_models: [],
    sketchbook_path: "/Users/dev/.octopush/sketchbook",
    get_token_report: {
      totalInput: 0, totalOutput: 0, totalCached: 0, totalCostUsd: 0,
      costBySession: [], costByModel: [], hourlyTrend: [], budgetRemaining: null, projectedDailyCost: 0,
    } satisfies TokenReport,
    get_perf_stats: {
      app: { rssBytes: 180 * MB, cpuPct: 1.1, processCount: 3 },
      daemon: { rssBytes: 24 * MB, cpuPct: 0.2, processCount: 1 },
      total: { rssBytes: 204 * MB, cpuPct: 1.3, processCount: 4 },
      disk: { freeBytes: 312 * 1024 * MB, totalBytes: 1000 * 1024 * MB },
      ts: 0,
    } satisfies PerfStats,
  },
};
