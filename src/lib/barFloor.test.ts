// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { keptByRoom, OPTIONAL_ORDER, readRow, rowFloor, type FloorRow } from "./barFloor";

describe("rowFloor", () => {
  it("adds every item at its floor, every gap and margin, and a hover reserve", () => {
    const row: FloorRow = {
      padding: 10,
      gap: 4,
      items: [
        { floor: 70, margin: 0, reserve: 0 },
        { floor: 28, margin: 0, reserve: 0 },
        {
          floor: 0,
          margin: 0,
          reserve: 0,
          row: {
            padding: 0,
            gap: 4,
            items: [
              { floor: 103, margin: 4, reserve: 0 }, // the name at 12ch, mr-1
              { floor: 32, margin: 0, reserve: 0 }, // the branch fact's icon box
              { floor: 59, margin: 0, reserve: 20 }, // the PR chip, Copy reserved
            ],
          },
        },
      ],
    };
    // 10 + 2×4 + 70 + 28 + (2×4 + 103 + 4 + 32 + 59 + 20)
    expect(rowFloor(row)).toBe(10 + 8 + 70 + 28 + 8 + 103 + 4 + 32 + 59 + 20);
  });

  it("keeps a shed item's slot: its gap still counts", () => {
    expect(rowFloor({ padding: 0, gap: 4, items: [{ floor: 0, margin: 0, reserve: 0 }, { floor: 20, margin: 0, reserve: 0 }] })).toBe(24);
  });
});

describe("keptByRoom — the cluster sheds by priority", () => {
  const needs = { branch: 103, meta: 90, ticket: 100, project: 60 };

  it("keeps everything when the room holds every need", () => {
    expect([...keptByRoom(1000, needs)]).toEqual([...OPTIONAL_ORDER]);
  });

  it("sheds the project first, then the ticket key, then the meta, then the branch value", () => {
    expect([...keptByRoom(103 + 90 + 100 + 59, needs)]).toEqual(["branch", "meta", "ticket"]);
    expect([...keptByRoom(103 + 90 + 99, needs)]).toEqual(["branch", "meta"]);
    expect([...keptByRoom(103 + 89, needs)]).toEqual(["branch"]);
    expect([...keptByRoom(102, needs)]).toEqual([]);
  });

  it("never skips a rung: a small project isn't kept once a larger atom before it is shed", () => {
    expect(keptByRoom(103 + 60, needs).has("project")).toBe(false);
  });

  it("treats an absent atom (no need) as kept, so it never blocks the next", () => {
    expect([...keptByRoom(103 + 60, { branch: 103, project: 60 })]).toEqual([...OPTIONAL_ORDER]);
  });

  it("allows half a pixel of sub-pixel slack, no more", () => {
    expect(keptByRoom(102.6, { branch: 103 }).has("branch")).toBe(true);
    expect(keptByRoom(102.4, { branch: 103 }).has("branch")).toBe(false);
  });

  it("keeps nothing in a track at or under its floor", () => {
    expect(keptByRoom(0, needs).size).toBe(0);
    expect(keptByRoom(-20, { branch: 0, meta: 0, ticket: 0, project: 0 }).size).toBe(0);
  });
});

describe("readRow — what the floor leaves out", () => {
  function row(html: string) {
    const host = document.createElement("div");
    host.innerHTML = html;
    document.body.appendChild(host);
    const el = host.firstElementChild!;
    return { el, done: () => host.remove() };
  }

  it("counts an optional item as nothing, the branch fact as its icon box, and skips what is out of flow", () => {
    const { el, done } = row(`
      <div style="display:flex;column-gap:4px;padding-left:10px">
        <span data-bar-optional="project" style="width:120px;margin-left:2px"></span>
        <span class="octo-prov" style="width:200px"></span>
        <span style="position:absolute;width:300px"></span>
        <span style="display:none;width:300px"></span>
      </div>`);
    const r = readRow(el, 32);
    expect(r.padding).toBe(10);
    expect(r.gap).toBe(4);
    expect(r.items.map((i) => i.floor)).toEqual([0, 32]);
    // A shed project carries no margin into the floor; its slot (the gap)
    // is still counted by rowFloor.
    expect(r.items[0].margin).toBe(0);
    done();
  });

  it("reads the identity cluster as a nested row", () => {
    const { el, done } = row(`
      <div style="display:flex">
        <div class="octo-header" style="display:flex;column-gap:4px">
          <span class="octo-prov"></span>
        </div>
      </div>`);
    const r = readRow(el, 32);
    expect(r.items).toHaveLength(1);
    expect(r.items[0].row?.gap).toBe(4);
    expect(r.items[0].row?.items[0].floor).toBe(32);
    done();
  });
});
