// The empty project's state stays mounted under the New mission sheet
// (#1352). One Escape closes the sheet and must not also leave the project,
// whatever order the two Escape listeners were registered in.
import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { useState } from "react";
import { flushSync } from "react-dom";
import { EmptyProjectState } from "./EmptyProjectState";
import { ModalShell } from "./ModalShell";

describe("EmptyProjectState under a sheet", () => {
  it("one Escape closes the sheet only, even when the empty state's listener came after the sheet's", () => {
    const onDismiss = vi.fn();
    const onSheetClose = vi.fn();
    let seen: KeyboardEvent | null = null;
    function Host({ showEmpty }: { showEmpty: boolean }) {
      const [open, setOpen] = useState(true);
      return (
        <>
          {open && (
            <ModalShell
              ariaLabel="A new mission"
              yieldEscape
              onClose={() => {
                onSheetClose();
                // Closing at once (a synchronous re-render) empties the
                // modal stack before the next listener runs.
                flushSync(() => setOpen(false));
              }}
            >
              <button type="button">inside</button>
            </ModalShell>
          )}
          {/* Mounted after the sheet: its window listener is registered
              after ModalShell's, as a focus refresh can leave it. */}
          {showEmpty && <EmptyProjectState projectName="p" onCreateWorkspace={vi.fn()} onDismiss={onDismiss} />}
        </>
      );
    }
    const { rerender, queryByRole } = render(<Host showEmpty={false} />);
    rerender(<Host showEmpty />);
    const spy = (e: KeyboardEvent) => {
      seen = e;
    };
    window.addEventListener("keydown", spy);
    try {
      fireEvent.keyDown(window, { key: "Escape", cancelable: true });
    } finally {
      window.removeEventListener("keydown", spy);
    }
    expect(onSheetClose).toHaveBeenCalledTimes(1);
    expect(queryByRole("dialog", { name: "A new mission" })).toBeNull();
    // ModalShell marks the Escape it handled.
    expect(seen!.defaultPrevented).toBe(true);
    expect(onDismiss).not.toHaveBeenCalled();
    // With the sheet gone, the next Escape is the empty state's.
    fireEvent.keyDown(window, { key: "Escape", cancelable: true });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
