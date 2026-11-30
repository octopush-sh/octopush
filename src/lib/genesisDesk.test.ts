import { describe, expect, it } from "vitest";
import { effectiveMode, modeOff, OWN_NEEDS_PRICES, OWN_NO_CREW, runsOnValue, TALK_NEEDS_API } from "./genesisDesk";
import { STEP_BY_STEP_TITLE } from "./connections";
import type { ActiveConnection } from "./ipc";
import { templatePrefill, templateSubject, templateUntouched, type ProjectTemplateCard } from "./projectTemplate";

const key: ActiveConnection = { id: "anthropic-key", model: null, unattendedCapable: true };
const cli: ActiveConnection = { id: "claude-code", model: null, unattendedCapable: false };

describe("the ways to begin (#1341)", () => {
  it("with nothing connected every mode can be chosen: what this Mac can do isn't known yet", () => {
    for (const mode of ["own", "gates", "talk"] as const) expect(modeOff(mode, null, null)).toBeNull();
    expect(effectiveMode("own", null, null)).toBe("own");
  });

  it("a CLI sign-in can't build on its own or talk it through, and says why", () => {
    expect(modeOff("own", cli, "cli")).toBe(STEP_BY_STEP_TITLE);
    expect(modeOff("talk", cli, "cli")).toBe(TALK_NEEDS_API);
    expect(modeOff("gates", cli, "cli")).toBeNull();
    expect(effectiveMode("own", cli, "cli")).toBe("gates");
    expect(effectiveMode("talk", cli, "cli")).toBe("gates");
  });

  it("on a key, on its own needs a crew whose models can be priced", () => {
    expect(modeOff("own", key, "first_build")).toBeNull();
    expect(modeOff("own", key, "unpriced")).toBe(OWN_NEEDS_PRICES);
    expect(modeOff("own", key, "gated")).toBe(OWN_NO_CREW);
    expect(modeOff("talk", key, "unpriced")).toBeNull();
    expect(effectiveMode("own", key, "unpriced")).toBe("gates");
    expect(effectiveMode("talk", key, "first_build")).toBe("talk");
  });

  it("Runs on names the CLI, the picked model, or the key", () => {
    expect(runsOnValue(cli, null, null)).toBe("Claude Code");
    expect(runsOnValue(key, null, null)).toBe("Anthropic key");
    expect(runsOnValue({ id: "ollama", model: "sample-model:7b", unattendedCapable: true }, null, null)).toBe("sample-model:7b, on this Mac");
  });
});

describe("a template's sentence (#1341)", () => {
  const card = {
    id: "landing-page", name: "Landing page", endsWith: "a page you can open", question: "What is the page for?",
    sampleSubject: "a neighbourhood bakery", lead: "A landing page for ", icon: "panel-top", variants: [], ready: true, needsLine: null,
  } satisfies ProjectTemplateCard;

  it("opens with the lead and says where the subject starts", () => {
    expect(templatePrefill(card)).toEqual({ text: "A landing page for a neighbourhood bakery", start: 19 });
    expect(templatePrefill(card, "a sample shop")).toEqual({ text: "A landing page for a sample shop", start: 19 });
    // An older backend sends no lead: the subject stands alone.
    expect(templatePrefill({ ...card, lead: undefined })).toEqual({ text: "a neighbourhood bakery", start: 0 });
  });

  it("the subject is what follows the lead, or the whole prompt once the lead is gone", () => {
    expect(templateSubject(card, "A landing page for a sample shop ")).toBe("a sample shop");
    expect(templateSubject(card, "a landing page for a sample shop")).toBe("a sample shop");
    expect(templateSubject(card, "A landing page for")).toBe("");
    expect(templateSubject(card, "A landing page formula")).toBe("A landing page formula");
    expect(templateSubject(card, "a sample shop")).toBe("a sample shop");
    expect(templateSubject({ ...card, lead: undefined }, "a sample shop")).toBe("a sample shop");
  });

  it("knows a sentence nobody edited", () => {
    expect(templateUntouched(card, "A landing page for a neighbourhood bakery")).toBe(true);
    expect(templateUntouched(card, "")).toBe(true);
    expect(templateUntouched(card, "A landing page for a sample shop")).toBe(false);
    expect(templateUntouched(null, "  ")).toBe(true);
    expect(templateUntouched(null, "a sample shop")).toBe(false);
  });
});
