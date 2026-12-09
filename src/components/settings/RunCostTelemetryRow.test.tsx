/**
 * Settings › Usage › Run cost (#1304): "Read Run cost from Claude Code's
 * telemetry" is off by default, its only writer is the backend command, a
 * failed save puts the switch back, and a user with telemetry of their own
 * gets an unavailable switch that says why. The privacy statement says
 * exactly what the switch does.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import type { RunCostTelemetryStatus } from "../../lib/types";

const getRunCostTelemetry = vi.fn();
const setRunCostTelemetry = vi.fn();
const saveSettings = vi.fn();
vi.mock("../../lib/ipc", () => ({
  ipc: {
    getRunCostTelemetry: (...a: unknown[]) => getRunCostTelemetry(...a),
    setRunCostTelemetry: (...a: unknown[]) => setRunCostTelemetry(...a),
    saveSettings: (...a: unknown[]) => saveSettings(...a),
  },
}));

import { RunCostTelemetryRow } from "./RunCostTelemetryRow";
import {
  RUN_COST_TELEMETRY_LABEL,
  RUN_COST_TELEMETRY_PRIVACY,
  RUN_COST_TELEMETRY_PRIVACY_LINE,
  RUN_COST_TELEMETRY_SCOPE,
} from "../../lib/runCostTelemetry";

const OFF: RunCostTelemetryStatus = { enabled: false, ownConfig: null, listening: false };
const THEIRS = { key: "OTEL_EXPORTER_OTLP_ENDPOINT", source: "your shell environment" };

const toggle = () => screen.getByTestId("usage-telemetry-switch");

async function mount() {
  await act(async () => {
    render(<RunCostTelemetryRow />);
  });
}

beforeEach(() => {
  getRunCostTelemetry.mockReset().mockResolvedValue(OFF);
  setRunCostTelemetry.mockReset().mockImplementation(async (enabled: boolean) => ({ ...OFF, enabled }));
  saveSettings.mockReset();
});

describe("RunCostTelemetryRow", () => {
  it("is off by default, with the label, the privacy statement and what it changes", async () => {
    await mount();
    expect(toggle()).toHaveAttribute("aria-checked", "false");
    expect(toggle()).not.toBeDisabled();
    expect(toggle()).toHaveAccessibleName(RUN_COST_TELEMETRY_LABEL);
    const card = document.querySelector('[data-tour="settings-usage-telemetry"]');
    expect(card).toHaveTextContent(RUN_COST_TELEMETRY_PRIVACY);
    expect(screen.getByTestId("usage-telemetry-note")).toHaveTextContent(RUN_COST_TELEMETRY_SCOPE);
  });

  it("states what is sent, where, and that nothing leaves the Mac", () => {
    for (const copy of [RUN_COST_TELEMETRY_PRIVACY, RUN_COST_TELEMETRY_PRIVACY_LINE]) {
      expect(copy).toMatch(/^Off by default\./);
      expect(copy).toContain("usage events (model and token counts)");
      expect(copy).toContain("to Octopush on this Mac over 127.0.0.1");
      expect(copy).toContain("Nothing leaves your Mac.");
    }
    // Claude Code sends every event it has to the receiver: the copy says
    // the rest is discarded rather than implying only usage is sent.
    expect(RUN_COST_TELEMETRY_PRIVACY).toContain("other telemetry events reach Octopush too and are discarded");
  });

  it("turning it on goes through its own command, never a whole-file save", async () => {
    await mount();
    await act(async () => {
      fireEvent.click(toggle());
    });
    expect(setRunCostTelemetry).toHaveBeenCalledWith(true);
    expect(saveSettings).not.toHaveBeenCalled();
    expect(toggle()).toHaveAttribute("aria-checked", "true");
  });

  it("reads a saved true as on, and turning it off saves false", async () => {
    getRunCostTelemetry.mockResolvedValue({ ...OFF, enabled: true, listening: true });
    await mount();
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "true"));
    await act(async () => {
      fireEvent.click(toggle());
    });
    expect(setRunCostTelemetry).toHaveBeenCalledWith(false);
    expect(toggle()).toHaveAttribute("aria-checked", "false");
  });

  it("puts the switch back when the save fails", async () => {
    setRunCostTelemetry.mockRejectedValue(new Error("settings.json couldn't be read"));
    await mount();
    await act(async () => {
      fireEvent.click(toggle());
    });
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "false"));
  });

  it("with telemetry of the user's own, the switch is unavailable and says why", async () => {
    getRunCostTelemetry.mockResolvedValue({ enabled: true, ownConfig: THEIRS, listening: false });
    await mount();
    await waitFor(() => expect(toggle()).toBeDisabled());
    expect(toggle()).toHaveAttribute("aria-checked", "false");
    const note = screen.getByTestId("usage-telemetry-note");
    expect(note).toHaveTextContent("Stays off: OTEL_EXPORTER_OTLP_ENDPOINT is set in your shell environment");
    expect(note).toHaveTextContent("Octopush leaves it there");
    expect(note).not.toHaveTextContent(RUN_COST_TELEMETRY_SCOPE);
    fireEvent.click(toggle());
    expect(setRunCostTelemetry).not.toHaveBeenCalled();
  });

  it("stays unavailable until the state is read", async () => {
    getRunCostTelemetry.mockReturnValue(new Promise(() => {}));
    await mount();
    expect(toggle()).toBeDisabled();
    expect(toggle()).toHaveAttribute("aria-checked", "false");
  });
});
