import { describe, it, expect } from "vitest";
import { BUNDLED_FONTS, copyrightNotice } from "./acknowledgements";

// The vendored files, read from disk, independently of the `?raw` import.
async function read(path: string): Promise<string> {
  // @ts-expect-error node:fs is untyped in this project
  const fs = await import("node:fs");
  return fs.readFileSync(path, "utf8");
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

  it("reads a notice across CRLF line ends and leading blank lines", () => {
    expect(copyrightNotice("\r\nCopyright A\r\nand B\r\n\r\nLicense")).toBe("Copyright A\nand B");
  });
});
