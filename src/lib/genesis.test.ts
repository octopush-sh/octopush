import { describe, it, expect } from "vitest";
import { deriveProjectName } from "./genesis";

describe("deriveProjectName", () => {
  it("drops filler words and keeps the significant tokens", () => {
    expect(deriveProjectName("Build me an iOS app to track my daily tasks")).toBe(
      "ios-track-daily-tasks",
    );
  });

  it("caps at four tokens", () => {
    expect(
      deriveProjectName("a habit tracker with streaks charts reminders widgets"),
    ).toBe("habit-tracker-streaks-charts");
  });

  it("falls back to the raw tokens when everything is filler", () => {
    // Unusual, but never lose the prompt entirely.
    expect(deriveProjectName("build me an app please")).toBe("build-me-an-app");
  });

  it("empty / whitespace → new-project (submit is disabled upstream anyway)", () => {
    expect(deriveProjectName("")).toBe("new-project");
    expect(deriveProjectName("   ")).toBe("new-project");
  });

  it("strips punctuation and keeps an accented letter as its plain one", () => {
    expect(deriveProjectName("Café ordering system!!!")).toBe("cafe-ordering-system");
  });

  it("names a prompt with accents after its plain letters (#2028)", () => {
    expect(deriveProjectName("página de recetas")).toBe("pagina-recetas");
    expect(deriveProjectName("diseño")).toBe("diseno");
    expect(deriveProjectName("über")).toBe("uber");
  });

  it("spells the letters NFD doesn't split the usual way", () => {
    expect(deriveProjectName("Straße Ørsted Łódź Æsir")).toBe("strasse-orsted-lodz-aesir");
  });

  it("leaves out Spanish filler as it does English", () => {
    expect(deriveProjectName("Quiero una aplicación para la lista de compras con mi familia")).toBe(
      "lista-compras-familia",
    );
  });

  it("keeps new-project for a prompt with no Latin letters", () => {
    expect(deriveProjectName("東京の天気アプリ")).toBe("new-project");
    expect(deriveProjectName("Приложение для заметок")).toBe("new-project");
  });

  it("caps each token so a giant no-whitespace paste can't blow the name limit", () => {
    const huge = "x".repeat(500);
    const out = deriveProjectName(`a ${huge} thing`);
    // Each token ≤ 24 chars.
    for (const token of out.split("-")) expect(token.length).toBeLessThanOrEqual(24);
  });
});
