/** Settings › Models' model dialog: a model Octopush has no price for (the
 *  connect panel's OpenAI-compatible server, #1319 C3) stays unpriced until a
 *  price is set here, and is priced once one is. */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ModelDialog } from "./ModelDialog";
import type { ModelInfo } from "../../lib/types";

const unpriced: ModelInfo = {
  id: "my-model",
  displayName: "my-model",
  inputCostPerM: 0,
  outputCostPerM: 0,
  cacheReadCostPerM: 0,
  cacheCreationCostPerM: 0,
  maxContext: 200000,
  supportsVision: false,
  supportsTools: true,
  tags: [],
  unpriced: true,
};

function open(initial: ModelInfo) {
  const onSubmit = vi.fn();
  render(<ModelDialog providerName="example.com" initial={initial} onSubmit={onSubmit} onClose={vi.fn()} />);
  const [input, output] = screen.getAllByRole("spinbutton");
  return { onSubmit, input, output, save: () => fireEvent.click(screen.getByRole("button", { name: "Save model" })) };
}

describe("ModelDialog — a model with no price", () => {
  it("stays unpriced while its prices are unset", () => {
    const { onSubmit, save } = open(unpriced);
    fireEvent.change(screen.getByPlaceholderText("display name (optional)"), { target: { value: "Mine" } });
    save();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ displayName: "Mine", unpriced: true }));
  });

  it("is priced once a price is set", () => {
    const { onSubmit, output, save } = open(unpriced);
    fireEvent.change(output, { target: { value: "2.5" } });
    save();
    const saved = onSubmit.mock.calls[0][0] as ModelInfo;
    expect(saved.outputCostPerM).toBe(2.5);
    expect(saved.unpriced).toBeUndefined();
  });

  it("never marks a priced model, a deliberate $0 included", () => {
    const { onSubmit, save } = open({ ...unpriced, unpriced: undefined });
    save();
    expect((onSubmit.mock.calls[0][0] as ModelInfo).unpriced).toBeUndefined();
  });
});
