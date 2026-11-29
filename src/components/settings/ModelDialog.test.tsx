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

function open(initial: ModelInfo, reservedIds?: Record<string, string>) {
  const onSubmit = vi.fn();
  render(<ModelDialog providerName="example.com" initial={initial} reservedIds={reservedIds} onSubmit={onSubmit} onClose={vi.fn()} />);
  const [input, output] = screen.getAllByRole("spinbutton");
  return {
    onSubmit,
    input,
    output,
    save: () => fireEvent.click(screen.getByRole("button", { name: "Save model" })),
  };
}

describe("ModelDialog — a builtin's id (#1337)", () => {
  const reserved = { "gpt-4o": "openai" };
  const line = (id: string) => `Octopush already has a model named ${id}, from openai, and a second by that name would take its calls.`;

  it("refuses a new model under it, in any case", () => {
    const onSubmit = vi.fn();
    render(<ModelDialog providerName="Corp-gateway" reservedIds={reserved} onSubmit={onSubmit} onClose={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText(/model id/), { target: { value: " GPT-4o " } });
    fireEvent.click(screen.getByRole("button", { name: "Add model" }));
    expect(screen.getByText(line("GPT-4o"))).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("keeps an entry stored under it when it is edited", () => {
    const { onSubmit, save } = open({ ...unpriced, id: "gpt-4o" }, reserved);
    save();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ id: "gpt-4o" }));
  });

  it("refuses renaming another model onto it", () => {
    const { onSubmit, save } = open(unpriced, reserved);
    fireEvent.change(screen.getByPlaceholderText(/model id/), { target: { value: "gpt-4o" } });
    save();
    expect(screen.getByText(line("gpt-4o"))).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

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
