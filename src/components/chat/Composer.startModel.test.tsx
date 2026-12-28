/**
 * Talk's starting model in the composer (#2042): the selector shows a model
 * the person can run from the start, and with nothing to run on, the line
 * above the card says what to connect and Send stays off.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

const ipcMock = vi.hoisted(() => ({
  getThreadPermissionMode: vi.fn(async () => ({ stored: "edit", effective: "edit", forced: false })),
}));
vi.mock("../../lib/ipc", () => ({
  // Everything else the Composer reads answers with nothing.
  ipc: new Proxy(ipcMock as Record<string, unknown>, { get: (target, name: string) => target[name] ?? (async () => []) }),
}));

import { Composer } from "./Composer";
import { useChatStore } from "../../stores/chatStore";
import { useConnectionStore } from "../../stores/connectionStore";
import { useProvidersStore } from "../../stores/providersStore";
import { TALK_MODEL_KEY } from "../../lib/talkModel";
import type { Connections } from "../../lib/ipc";
import type { ModelInfo, ProviderConfig } from "../../lib/types";

const model = (id: string, displayName: string): ModelInfo =>
  ({ id, displayName, inputCostPerM: 1, outputCostPerM: 1, maxContext: 200000, supportsTools: true, tags: [] }) as unknown as ModelInfo;

const PROVIDERS = [
  { name: "anthropic", enabled: true, local: false, models: [model("claude-sonnet-5-5", "Claude Sonnet 5.5")] },
  { name: "openai", enabled: true, local: false, models: [model("gpt-6.1-terra", "GPT-6.1 Terra")] },
] as ProviderConfig[];

function connections(openaiKey: "ready" | "absent", active: Connections["active"] = null): Connections {
  const c = (id: "claude-code" | "anthropic-key" | "openai-key", state: "ready" | "detected" | "absent") => ({
    id, state, detail: null, source: null, foundBy: null, unattendedCapable: false, updateTo: null, timedOut: false, models: null,
  });
  return {
    providers: [
      { provider: "claude", label: "Claude", other: false, candidates: [c("claude-code", active ? "detected" : "absent"), c("anthropic-key", "absent")] },
      { provider: "openai", label: "OpenAI", other: false, candidates: [c("openai-key", openaiKey)] },
    ],
    active,
    git: "found",
  };
}

beforeEach(() => {
  localStorage.removeItem(TALK_MODEL_KEY);
  useChatStore.setState({ activeThreadByWs: { w1: "t1" }, streamingByWs: {}, messagesByWs: {}, model: "claude-sonnet-5-5", noTalkModel: false });
  useProvidersStore.setState({ providers: PROVIDERS, loaded: true, refresh: async () => {} });
});

describe("Composer — Talk's starting model (#2042)", () => {
  it("shows a model of the connected provider before anything is sent", async () => {
    useConnectionStore.setState({ phase: "done", report: connections("ready", { id: "openai-key", model: null, unattendedCapable: true }) });
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    expect(await screen.findByRole("button", { name: "Model: GPT-6.1 Terra" })).toBeInTheDocument();
    expect(document.querySelector('[data-tour="talk-connect"]')?.closest("[inert]")).not.toBeNull();
  });

  it("with only a Claude plan, says what to connect, keeps Send off, and still runs a `$` command", async () => {
    useConnectionStore.setState({ phase: "done", report: connections("absent", { id: "claude-code", model: null, unattendedCapable: false }) });
    const onOpenModels = vi.fn();
    render(<Composer workspaceId="w1" workspacePath="/ws" onOpenModels={onOpenModels} />);
    expect(await screen.findByText(/your Claude Code sign-in can't run it/)).toBeInTheDocument();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "hello" } });
    expect(screen.getByRole("button", { name: /^Send/ })).toHaveAttribute("aria-disabled", "true");
    fireEvent.change(input, { target: { value: "$ ls" } });
    expect(screen.getByRole("button", { name: /^Send/ })).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("button", { name: "Connect a provider" }));
    expect(onOpenModels).toHaveBeenCalled();
  });
});
