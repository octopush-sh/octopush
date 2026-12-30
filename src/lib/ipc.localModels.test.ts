/** The webview's half of local model discovery (#1970): the command name and
 *  its argument. The Rust side pins its half in `local_models.rs` (the
 *  `a_discovery_reads_as_the_ipc_shape` test). */
import { describe, it, expect, afterEach } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { ipc, type LocalModels } from "./ipc";

afterEach(() => clearMocks());

describe("ipc local model discovery", () => {
  it("asks discover_local_models for one provider by name", async () => {
    const answer: LocalModels = {
      provider: "ollama",
      base: "http://localhost:11434/v1",
      state: "answered",
      server: "ollama",
      models: [
        {
          id: "sample-coder:7b",
          sizeBytes: 4683087332,
          parameters: "7.6B",
          quantization: "Q4_K_M",
          nativeContext: 32768,
          servedContext: null,
          tools: "yes",
          vision: "unknown",
        },
      ],
    };
    const calls: [string, unknown][] = [];
    mockIPC((cmd, args) => {
      calls.push([cmd, args]);
      return answer;
    });
    await expect(ipc.discoverLocalModels("ollama")).resolves.toEqual(answer);
    expect(calls).toEqual([["discover_local_models", { providerName: "ollama" }]]);
  });
});
