import { describe, it, expect } from "vitest";

/**
 * Atelier, refined (#1352, CLAUDE.md "Upright serif, sparingly"): a
 * placeholder reads in sans, mute, in every field. A mono field (a key, a
 * JSON paste, a token, a command) carries `placeholder:font-sans`, so its
 * hint never reads as data typed in. The shared field constants (`FIELD` in
 * lib/sheetStyles.ts, `ROW_INPUT`, `DIRECT_FIELD`, New project's and New
 * mission's `FIELD`) carry it, so a field built on one is sans whatever
 * voice it adds. The serif placeholders are a brief's and a headline
 * field's, which read in their field's serif (SERIF_FIELDS below).
 *
 * The scan reads whole elements: every `<input>` and `<textarea>` with a
 * placeholder, its `className` expression with the constants it names
 * resolved (in its own file, or through an import), so a class that comes
 * from a shared constant counts as if it were written on the element. A
 * wrapper that hands its `placeholder` and `className` props to its own field
 * (WRAPPERS below, such as Direct's brief) is read at every place it is used,
 * as if it were the field; a test keeps that list whole.
 */

type Sources = Record<string, string>;

/** `const NAME = "…"`, `'…'` or a template literal, anywhere in a file. */
const CONST_RE = /\bconst\s+([A-Za-z_$][\w$]*)\s*(?::\s*[\w<>[\]|\s"']+)?=\s*(?:\n\s*)?(["'`])((?:\\.|(?!\2)[\s\S])*)\2/g;

function constantsOf(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(CONST_RE)) if (!out.has(m[1])) out.set(m[1], m[3]);
  return out;
}

/** The glob key a relative import names, if it is one of the sources. */
function resolveImport(from: string, spec: string, src: Sources): string | null {
  if (!spec.startsWith(".")) return null;
  const parts = from.split("/").slice(0, -1);
  for (const seg of spec.split("/")) {
    if (seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  const base = parts.join("/");
  for (const key of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (Object.hasOwn(src, key)) return key;
  }
  return null;
}

/** Local name → [module key, exported name] for a file's relative imports. */
function importsOf(path: string, text: string, src: Sources): Map<string, [string, string]> {
  const out = new Map<string, [string, string]>();
  for (const m of text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
    const key = resolveImport(path, m[2], src);
    if (!key) continue;
    for (const raw of m[1].split(",")) {
      const [name, alias] = raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
      if (name) out.set((alias ?? name).trim(), [key, name.trim()]);
    }
  }
  return out;
}

function makeResolver(src: Sources) {
  const consts = new Map<string, Map<string, string>>();
  const imports = new Map<string, Map<string, [string, string]>>();
  const constsOf = (p: string) => {
    if (!consts.has(p)) consts.set(p, constantsOf(src[p]));
    return consts.get(p)!;
  };
  const importsFor = (p: string) => {
    if (!imports.has(p)) imports.set(p, importsOf(p, src[p], src));
    return imports.get(p)!;
  };
  /** The class text a name stands for in a file, its own `${…}` expanded. */
  function value(path: string, name: string, depth = 0): string {
    if (depth > 8) return "";
    const own = constsOf(path).get(name);
    if (own !== undefined) return expand(path, own, depth + 1);
    const imp = importsFor(path).get(name);
    if (imp) return value(imp[0], imp[1], depth + 1);
    return "";
  }
  /** A class expression's text: its literals, and every name in it resolved. */
  function expand(path: string, expr: string, depth = 0): string {
    const names = expr.match(/[A-Za-z_$][\w$]*/g) ?? [];
    const resolved = names.map((n) => value(path, n, depth)).filter(Boolean);
    return `${expr} ${resolved.join(" ")}`;
  }
  return expand;
}

/** The components that hand their `placeholder` and `className` props to
 *  their own `<input>` or `<textarea>`, keyed by name, with the file that
 *  defines them. The field inside reads `className={className}`, which says
 *  nothing, so the scan reads each place the wrapper is used instead. */
const WRAPPERS: Record<string, string> = {
  RichPromptTextarea: "src/components/direct/RichPromptTextarea.tsx",
};

/** Every `<input …>` / `<textarea …>` opening tag, or a wrapper's, and the
 *  line it starts on. */
function fieldTags(text: string): { tag: string; line: number }[] {
  const out: { tag: string; line: number }[] = [];
  const re = new RegExp(`<(${["input", "textarea", ...Object.keys(WRAPPERS)].join("|")})\\b`, "g");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let depth = 0;
    let quote: string | null = null;
    let i = m.index + m[0].length;
    for (; i < text.length; i++) {
      const c = text[i];
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
    }
    out.push({ tag: text.slice(m.index, i + 1), line: text.slice(0, m.index).split("\n").length });
  }
  return out;
}

/** An attribute's value: a string, or the expression inside `{…}`. */
function attr(tag: string, name: string): string | null {
  const at = tag.search(new RegExp(`\\s${name}=`));
  if (at < 0) return null;
  let i = tag.indexOf("=", at) + 1;
  const open = tag[i];
  if (open === '"' || open === "'") return tag.slice(i + 1, tag.indexOf(open, i + 1));
  if (open !== "{") return null;
  let depth = 0;
  const start = i;
  for (; i < tag.length; i++) {
    if (tag[i] === "{") depth++;
    else if (tag[i] === "}" && --depth === 0) break;
  }
  return tag.slice(start + 1, i);
}

interface PlaceholderFinding {
  file: string;
  line: number;
  voice: "mono" | "serif";
  placeholder: string;
}

/** Fields with a placeholder whose own voice isn't sans and that don't give
 *  the placeholder the sans voice. */
function scanPlaceholders(src: Sources): PlaceholderFinding[] {
  const expand = makeResolver(src);
  const out: PlaceholderFinding[] = [];
  for (const [file, text] of Object.entries(src)) {
    for (const { tag, line } of fieldTags(text)) {
      const placeholder = attr(tag, "placeholder");
      if (placeholder === null) continue;
      const cls = attr(tag, "className");
      const tokens = new Set((cls === null ? "" : expand(file, cls)).split(/[\s"'`{}$]+/));
      const voice = tokens.has("font-mono") ? "mono" : tokens.has("font-serif") ? "serif" : null;
      if (tokens.has("placeholder:font-sans")) continue;
      if (voice === null && !tokens.has("placeholder:font-mono") && !tokens.has("placeholder:font-serif")) continue;
      out.push({ file, line, voice: voice ?? "mono", placeholder: placeholder.trim().replace(/\s+/g, " ") });
    }
  }
  return out;
}

const all = import.meta.glob("../**/*.{ts,tsx}", { eager: true, query: "?raw", import: "default" }) as Sources;
/** Glob keys are relative to this file (`./x.ts` here, `../components/x.tsx`
 *  elsewhere); the scan keys every source by its path under src/ instead, so
 *  an import resolves the same way from any folder. */
const fromHere = (key: string) => (key.startsWith("./") ? `src/lib/${key.slice(2)}` : `src/${key.replace(/^\.\.\//, "")}`);
const SOURCES: Sources = Object.fromEntries(
  Object.entries(all)
    .filter(([p]) => !/\.test\.tsx?$/.test(p))
    .map(([p, text]) => [fromHere(p), text]),
);

/** The fields whose text is serif, so their placeholder is too: a brief,
 *  and an editable headline. Keyed by file, then by the placeholder as the
 *  source writes it. */
const SERIF_FIELDS: Record<string, string> = {
  "src/components/GenesisPrompt.tsx": "the Welcome desk's brief",
  "src/components/PipelineSetup.tsx": "Direct's brief, a RichPromptTextarea",
  "src/components/PipelineBuilder.tsx": "the crew's name, the builder's headline",
  "src/components/RoleEditor.tsx": "the role's name, the sheet's headline",
};

describe("the scan", () => {
  const FIELD = 'export const FIELD = "w-full border placeholder:text-octo-mute";';
  const field = (cls: string) => `import { FIELD } from "../lib/styles";
export function F() {
  return <input value={v} onChange={(e) => set(e.target.value)} placeholder="Type a sentence" className={${cls}} />;
}`;

  it("resolves a class from a shared constant through an import, past an arrow in an earlier attribute", () => {
    const found = scanPlaceholders({ "src/lib/styles.ts": FIELD, "src/components/F.tsx": field("`${FIELD} font-mono`") });
    expect(found).toEqual([{ file: "src/components/F.tsx", line: 3, voice: "mono", placeholder: "Type a sentence" }]);
  });

  it("passes the field once the shared constant gives the placeholder sans", () => {
    const sans = FIELD.replace("placeholder:", "placeholder:font-sans placeholder:");
    expect(scanPlaceholders({ "src/lib/styles.ts": sans, "src/components/F.tsx": field("`${FIELD} font-mono`") })).toEqual([]);
  });

  it("reads a constant in the same file, and leaves a sans field alone", () => {
    const local = 'const CLS = `${BASE} font-mono`;\nconst BASE = "border";\n<textarea placeholder="Say it" className={CLS} />';
    expect(scanPlaceholders({ "src/components/G.tsx": local })).toHaveLength(1);
    expect(scanPlaceholders({ "src/components/H.tsx": '<input placeholder="Say it" className="border" />' })).toEqual([]);
  });

  it("reads a wrapper's field where the wrapper is used", () => {
    const brief = (cls: string) => `<RichPromptTextarea value={task} onChange={setTask} placeholder={"Say it"} className="${cls}" />`;
    expect(scanPlaceholders({ "src/components/B.tsx": brief("font-mono text-[12px]") })).toEqual([
      { file: "src/components/B.tsx", line: 1, voice: "mono", placeholder: '"Say it"' },
    ]);
    expect(scanPlaceholders({ "src/components/B.tsx": brief("font-mono placeholder:font-sans") })).toEqual([]);
  });
});

describe("placeholder voice", () => {
  it("reads every source", () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(50);
    expect(SOURCES["src/lib/sheetStyles.ts"]).toContain("export const FIELD");
  });

  it("no placeholder takes the serif on its own", () => {
    const offenders: string[] = [];
    for (const [path, text] of Object.entries(SOURCES))
      text.split("\n").forEach((line, i) => {
        if (line.includes("placeholder:font-serif")) offenders.push(`${path}:${i + 1}`);
      });
    expect(offenders, "placeholders are sans; a brief's reads in its field's serif").toEqual([]);
  });

  it("every mono field's placeholder is sans", () => {
    const mono = scanPlaceholders(SOURCES).filter((f) => f.voice === "mono");
    expect(mono.map((f) => `${f.file}:${f.line} ${f.placeholder}`), "add placeholder:font-sans (or build the field on a shared FIELD)").toEqual([]);
  });

  it("the only serif placeholders are a brief's and a headline field's", () => {
    const serif = scanPlaceholders(SOURCES).filter((f) => f.voice === "serif");
    expect(serif.filter((f) => !Object.hasOwn(SERIF_FIELDS, f.file)).map((f) => `${f.file}:${f.line}`)).toEqual([]);
    // Each exception is still there to excuse.
    expect(new Set(serif.map((f) => f.file))).toEqual(new Set(Object.keys(SERIF_FIELDS)));
  });

  it("catches the fields built on a shared constant the moment it loses the sans", () => {
    const without = (file: string) => ({
      ...SOURCES,
      [file]: SOURCES[file].replace(/ placeholder:font-sans/g, ""),
    });
    const flagged = (file: string) => new Set(scanPlaceholders(without(file)).map((f) => f.file));
    // lib/sheetStyles.ts's FIELD: the confirm's typed check, the crew paste,
    // the PR composer.
    for (const f of ["src/components/ConfirmDialog.tsx", "src/components/CrewImportSheet.tsx", "src/components/PrComposer.tsx"])
      expect(flagged("src/lib/sheetStyles.ts")).toContain(f);
    // New project's FIELD (the token), Direct's (a decision), Settings' row.
    // New mission is flagged only because the strip takes the sans off its
    // setup script too, which writes its own and isn't built on FIELD; the
    // test below is what pins FIELD.
    expect(flagged("src/components/NewProjectFlow.tsx")).toContain("src/components/NewProjectFlow.tsx");
    expect(flagged("src/components/MissionCreator.tsx")).toContain("src/components/MissionCreator.tsx");
    expect(flagged("src/lib/directStyles.ts")).toContain("src/components/RunControlBar.tsx");
    expect(flagged("src/components/settings/shared.tsx")).toContain("src/components/settings/McpServerForm.tsx");
  });

  it("every shared field constant gives the placeholder sans", () => {
    // Pinned on the constant itself: a constant no mono field with a
    // placeholder is built on yet (New mission's FIELD today) would lose the
    // sans unseen by the sweep above until one is.
    const shared: [string, string][] = [
      ["src/lib/sheetStyles.ts", "FIELD"],
      ["src/components/settings/shared.tsx", "ROW_INPUT"],
      ["src/lib/directStyles.ts", "DIRECT_FIELD"],
      ["src/components/NewProjectFlow.tsx", "FIELD"],
      ["src/components/MissionCreator.tsx", "FIELD"],
    ];
    for (const [file, name] of shared) {
      const value = constantsOf(SOURCES[file]).get(name);
      expect(value, `${file} defines ${name}`).toBeDefined();
      expect(value!.split(/\s+/), `${file}'s ${name}`).toContain("placeholder:font-sans");
    }
  });

  it("reads Direct's brief through its wrapper", () => {
    const brief = scanPlaceholders(SOURCES).filter((f) => f.file === "src/components/PipelineSetup.tsx");
    expect(brief.map((f) => f.voice)).toEqual(["serif"]);
  });

  it("knows every wrapper that hands its className to a field with a placeholder", () => {
    const passing = new Set<string>();
    for (const [file, text] of Object.entries(SOURCES))
      for (const { tag } of fieldTags(text)) {
        if (!/^<(input|textarea)\b/.test(tag) || attr(tag, "placeholder") === null) continue;
        if (/(^|[^.\w$])className\b/.test(attr(tag, "className") ?? "")) passing.add(file);
      }
    expect([...passing].sort(), "add the component to WRAPPERS so its uses are read").toEqual(Object.values(WRAPPERS).sort());
  });
});
