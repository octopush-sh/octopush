import { describe, it, expect } from "vitest";
import { BUNDLED_FONTS, copyrightNotice } from "./acknowledgements";

// The vendored files, read from disk, independently of the `?raw` import.
async function read(path: string): Promise<string> {
  // @ts-expect-error node:fs is untyped in this project
  const fs = await import("node:fs");
  return fs.readFileSync(path, "utf8");
}

// The copyright string (name ID 0, Windows platform) a bundled WOFF2 font
// carries in its `name` table: the font's own word on who holds it.
async function fontCopyright(path: string): Promise<string | null> {
  // @ts-expect-error node:fs is untyped in this project
  const fs = await import("node:fs");
  // @ts-expect-error node:zlib is untyped in this project
  const zlib = await import("node:zlib");
  const file: Uint8Array = fs.readFileSync(path);
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (view.getUint32(0) !== 0x774f4632) throw new Error(`${path} is not WOFF2`);
  const numTables = view.getUint16(12);
  let at = 48;
  const base128 = () => {
    let value = 0;
    for (let i = 0; i < 5; i++) {
      const byte = file[at++];
      value = value * 128 + (byte & 0x7f);
      if (!(byte & 0x80)) return value;
    }
    throw new Error("bad UIntBase128");
  };
  let offset = 0;
  let name: { offset: number; length: number } | null = null;
  for (let t = 0; t < numTables; t++) {
    const flags = file[at++];
    const tagIndex = flags & 0x3f;
    if (tagIndex === 63) at += 4;
    const version = flags >> 6;
    const origLength = base128();
    // glyf (10) and loca (11) are transformed at version 0; every other table at a non-zero one.
    const transformed = tagIndex === 10 || tagIndex === 11 ? version === 0 : version !== 0;
    const length = transformed ? base128() : origLength;
    if (tagIndex === 5) name = { offset, length };
    offset += length;
  }
  if (!name) return null;
  const tables: Uint8Array = zlib.brotliDecompressSync(file.subarray(at, at + view.getUint32(20)));
  const table = new DataView(tables.buffer, tables.byteOffset + name.offset, name.length);
  const count = table.getUint16(2);
  const strings = table.getUint16(4);
  for (let r = 0; r < count; r++) {
    const rec = 6 + r * 12;
    if (table.getUint16(rec) !== 3 || table.getUint16(rec + 6) !== 0) continue;
    const length = table.getUint16(rec + 8);
    const start = strings + table.getUint16(rec + 10);
    let text = "";
    for (let i = 0; i < length; i += 2) text += String.fromCharCode(table.getUint16(start + i));
    return text;
  }
  return null;
}

describe("acknowledgements (#1403)", () => {
  it("lists every bundled font family, each with its vendored OFL-1.1 file verbatim", async () => {
    const files: Record<string, string> = {
      Spectral: "src/assets/fonts/OFL.txt",
      "JetBrains Mono": "src/assets/fonts/OFL-JetBrainsMono.txt",
      Fraunces: "src/assets/fonts/OFL-Fraunces.txt",
    };
    expect(BUNDLED_FONTS.map((f) => f.name).sort()).toEqual(Object.keys(files).sort());
    for (const font of BUNDLED_FONTS) {
      expect(font.license, font.name).toBe("OFL-1.1");
      expect(font.text, font.name).toBe(await read(files[font.name]));
      expect(font.text, font.name).toContain("SIL OPEN FONT LICENSE Version 1.1");
      expect(font.text, font.name).toContain("DISCLAIMER");
    }
  });

  it("takes each copyright notice from its license file's first paragraph", () => {
    const mono = BUNDLED_FONTS.find((f) => f.name === "JetBrains Mono")!;
    expect(copyrightNotice(mono.text)).toBe(
      "Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono)",
    );
    for (const font of BUNDLED_FONTS) expect(copyrightNotice(font.text), font.name).toMatch(/^Copyright /);
  });

  it("credits Spectral to its own authors, as the bundled font itself does", async () => {
    const spectral = BUNDLED_FONTS.find((f) => f.name === "Spectral")!;
    const notice = copyrightNotice(spectral.text);
    for (const woff2 of ["Spectral-Regular.woff2", "Spectral-Medium.woff2"]) {
      const embedded = await fontCopyright(`src/assets/fonts/${woff2}`);
      expect(embedded, woff2).toMatch(/Spectral Project Authors/);
      expect(notice, woff2).toContain(embedded!.trim());
    }
    expect(notice).toBe("Copyright 2017 The Spectral Project Authors (https://github.com/productiontype/Spectral)");
  });

  it("credits Fraunces with the single notice the bundled font carries", async () => {
    const fraunces = BUNDLED_FONTS.find((f) => f.name === "Fraunces")!;
    const embedded = await fontCopyright("src/assets/fonts/Fraunces-Variable.woff2");
    expect(embedded).toMatch(/Fraunces Project Authors/);
    expect(copyrightNotice(fraunces.text)).toBe(embedded!.trim());
  });

  it("carries the same canonical OFL 1.1 text after every font's notice", () => {
    // The body after the notice, with line ends, trailing spaces and the FAQ link's scheme normalised.
    const body = (text: string) =>
      text.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim().split(/\n\s*\n/).slice(1).join("\n\n").replace("http://", "https://");
    const reference = body(BUNDLED_FONTS.find((f) => f.name === "JetBrains Mono")!.text);
    expect(reference).toContain("to use, study, copy, merge, embed, modify,");
    expect(reference).toContain("This restriction only applies to the primary font name as");
    expect(reference).toContain("OR FROM\nOTHER DEALINGS IN THE FONT SOFTWARE.");
    for (const font of BUNDLED_FONTS) expect(body(font.text), font.name).toBe(reference);
  });

  it("reads a notice across CRLF line ends and leading blank lines", () => {
    expect(copyrightNotice("\r\nCopyright A\r\nand B\r\n\r\nLicense")).toBe("Copyright A\nand B");
  });
});
