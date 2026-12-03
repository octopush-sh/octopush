/** Settings › Projects (#1361): each open project's "Follow REVIEW.md"
 *  switch, on by default, read and written per project. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const reviewRubricOn = vi.fn();
const setReviewRubricOn = vi.fn();
vi.mock("../../lib/ipc", () => ({
  ipc: {
    reviewRubricOn: (...a: unknown[]) => reviewRubricOn(...a),
    setReviewRubricOn: (...a: unknown[]) => setReviewRubricOn(...a),
  },
}));

import { ProjectsPane, REVIEW_RULES_HELP } from "./ProjectsPane";
import { useProjectStore } from "../../stores/projectStore";

const project = (id: string, name: string) => ({ id, name, path: `/code/${name}`, jiraProjectKey: null, pinned: false, tint: null });

beforeEach(() => {
  reviewRubricOn.mockReset().mockImplementation(async (id: string) => id !== "p2");
  setReviewRubricOn.mockReset().mockResolvedValue(undefined);
  useProjectStore.setState({ recent: [project("p1", "acme-api"), project("p2", "acme-web")] });
});

describe("ProjectsPane", () => {
  it("shows each project's switch as stored, and says what it follows", async () => {
    render(<ProjectsPane />);
    expect(screen.getByText(REVIEW_RULES_HELP)).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("review-rules-p2").getAttribute("aria-checked")).toBe("false"));
    expect(screen.getByTestId("review-rules-p1").getAttribute("aria-checked")).toBe("true");
  });

  it("turns it off for one project only", async () => {
    render(<ProjectsPane />);
    await waitFor(() => expect(reviewRubricOn).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId("review-rules-p1"));
    expect(setReviewRubricOn).toHaveBeenCalledWith("p1", false);
    await waitFor(() => expect(screen.getByTestId("review-rules-p1").getAttribute("aria-checked")).toBe("false"));
  });

  it("puts the switch back when the write fails", async () => {
    setReviewRubricOn.mockRejectedValue(new Error("db"));
    render(<ProjectsPane />);
    await waitFor(() => expect(reviewRubricOn).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId("review-rules-p1"));
    await waitFor(() => expect(screen.getByTestId("review-rules-p1").getAttribute("aria-checked")).toBe("true"));
  });

  it("says to open a project when none is", () => {
    useProjectStore.setState({ recent: [] });
    render(<ProjectsPane />);
    expect(screen.getByText("Open a project to choose its settings.")).toBeTruthy();
  });
});
