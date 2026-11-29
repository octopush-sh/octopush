/**
 * The app's frame backstop (#1330): `index.html` carries one CSP directive,
 * `frame-src http://127.0.0.1:*`, so nothing framed in the app can be moved
 * to a page anywhere else (a meta refresh in the result card's window
 * included: WebKit checks the embedding document's frame-src on every
 * navigation of the frame). Tauri adds no policy of its own while the config
 * sets none, and every frame the app draws is one this policy allows.
 */
import { describe, it, expect } from "vitest";
import indexHtml from "../../index.html?raw";
import tauriConf from "../../src-tauri/tauri.conf.json?raw";
import { windowUrl } from "./resultCard";

/** Every source file of the app, by its path from `src/`. */
const SOURCES = Object.fromEntries(
  Object.entries(
    import.meta.glob(["../**/*.{ts,tsx}", "!../**/*.test.{ts,tsx}"], { query: "?raw", import: "default", eager: true }) as Record<string, string>,
  ).map(([path, text]) => [path.replace(/^\.\.\//, "").replace(/^\.\//, "lib/"), text]),
);

/** The CSP the app's page declares, as one string per policy. */
function declaredPolicies(): string[] {
  const doc = new DOMParser().parseFromString(indexHtml, "text/html");
  return [...doc.querySelectorAll("meta")]
    .filter((m) => (m.getAttribute("http-equiv") ?? "").toLowerCase() === "content-security-policy")
    .map((m) => m.getAttribute("content") ?? "");
}

/** Whether `url` matches one of `sources` (`scheme://host:*` or `scheme://host:port`). */
function frameSrcAllows(url: string, sources: string[]): boolean {
  const u = new URL(url);
  return sources.some((source) => {
    const m = /^([a-z]+):\/\/([^:/]+):(\*|\d+)$/.exec(source);
    if (!m) return false;
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    return u.protocol === `${m[1]}:` && u.hostname === m[2] && (m[3] === "*" || m[3] === port);
  });
}

describe("the app's frame-src backstop", () => {
  it("declares exactly one policy, frame-src only, allowing nothing but the loopback preview", () => {
    const policies = declaredPolicies();
    expect(policies).toHaveLength(1);
    const directives = policies[0]
      .split(";")
      .map((d) => d.trim())
      .filter(Boolean);
    expect(directives).toEqual(["frame-src http://127.0.0.1:*"]);
  });

  it("declares it before any script runs or any frame can exist", () => {
    const meta = indexHtml.indexOf('http-equiv="Content-Security-Policy"');
    expect(meta).toBeGreaterThan(0);
    expect(meta).toBeLessThan(indexHtml.indexOf("<script"));
    expect(meta).toBeLessThan(indexHtml.indexOf("</head>"));
  });

  it("is the only policy: Tauri injects none while the config sets none", () => {
    // tauri-codegen and the asset protocol add a CSP (meta, hashes, header)
    // only when `app.security.csp`, or `devCsp` in dev, is set.
    const conf = JSON.parse(tauriConf) as { app: { security: Record<string, unknown> } };
    expect(conf.app.security.csp).toBeNull();
    expect(conf.app.security).not.toHaveProperty("devCsp");
    expect(conf.app.security).not.toHaveProperty("pattern");
  });

  it("allows the result card's window and nothing else on the web", () => {
    const sources = declaredPolicies()[0].replace(/^\s*frame-src\s+/, "").split(/\s+/);
    const framed = windowUrl("http://127.0.0.1:40020/", 40020);
    expect(framed).not.toBeNull();
    expect(frameSrcAllows(framed!, sources)).toBe(true);
    for (const elsewhere of ["https://elsewhere.example/", "http://localhost:40020/", "http://192.168.1.2:80/", "http://127.0.0.2:40020/"]) {
      expect(frameSrcAllows(elsewhere, sources), elsewhere).toBe(false);
    }
  });

  it("covers every frame the app draws", () => {
    // A new <iframe> must be either an about: document (srcDoc) or a loopback
    // preview, or this policy blocks it: name it here once it is.
    const files = Object.keys(SOURCES).filter((f) => SOURCES[f].includes("<iframe"));
    expect(files.sort()).toEqual(["components/ResultCard.tsx", "quickview/QuickViewPreviews.tsx"]);
    const quickView = SOURCES["quickview/QuickViewPreviews.tsx"];
    const frame = quickView.slice(quickView.indexOf("<iframe"), quickView.indexOf("/>", quickView.indexOf("<iframe")));
    expect(frame).toContain("srcDoc=");
    expect(frame).not.toMatch(/\ssrc=/);
  });
});
