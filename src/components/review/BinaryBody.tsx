import { useRef, useState, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { Maximize2 } from "lucide-react";
import { IconAction } from "../controls/Button";
import { StatusLine } from "../StatusLine";
import { ImageSheet } from "./ImageSheet";
import { ImageVersions, ImageViewControl, isDrawn, type Side, type Told } from "./ImageVersions";
import { useFileVersion, useNearScreen, useVersionImage, type VersionRead } from "../../hooks/useFileVersion";
import { binarySummary, noPreviewWhy, type BinaryChange } from "../../lib/binaryChange";
import type { FileVersionRef } from "../../lib/ipc";
import { tourId } from "../../lib/tour/ids";
import { useReviewPrefs, type ImageView } from "../../stores/reviewPrefsStore";

/** The stage's height follows the card's width (`cqw`, of the body) and the
 *  window, never the image in it: so it has room for a full window's
 *  screenshot, and no card changes size as images come and go. Two halves side
 *  by side are each half as wide, so they need about half the height. */
const stage = (halves: boolean) =>
  ({ "--stage": `clamp(368px, ${halves ? 36 : 68}cqw, min(62vh, 760px))`, height: "var(--stage)" }) as CSSProperties;
/** Names that promise an image, so its room is there before it is read. */
const IMAGE_NAME = /\.(png|jpe?g|gif|webp|avif|bmp|ico|tiff?|hei[cf])$/i;

interface Props {
  change: BinaryChange;
  workspacePath: string;
  collapsed: boolean;
  /** Opens the working copy in the editor. Absent when that isn't the version
   *  on the card. */
  onOpen?: () => void;
}

/**
 * The body of a binary file's card (#1890): one line saying what the file is
 * and how it changed and, for an image, its two versions. They are read only
 * while the card is open and near the screen. An image this Mac can't decode
 * leaves the line standing in for it.
 */
export function BinaryBody({ change, workspacePath, collapsed, onOpen }: Props) {
  const body = useRef<HTMLDivElement>(null);
  const near = useNearScreen(body);
  const [large, setLarge] = useState(false);
  // The sheet draws the card's images: they stay while it is open, wherever a
  // file added above has pushed the card.
  const on = large || (near && !collapsed);
  const view = useReviewPrefs((s) => s.imageView);
  const setView = useReviewPrefs((s) => s.setImageView);
  // Both by content id, so a version that changes starts clean.
  const [broken, setBroken] = useState<ReadonlySet<string>>(new Set());
  const [turned, setTurned] = useState<ReadonlySet<string>>(new Set());
  const told: Told = {
    onBroken: (id) => setBroken((s) => new Set(s).add(id)),
    onTurned: (id) => setTurned((s) => (s.has(id) ? s : new Set(s).add(id))),
  };

  const path = change.new?.path ?? change.old?.path ?? "";
  const before = useFileVersion(workspacePath, change.old, on);
  const after = useFileVersion(workspacePath, change.new, on);
  const beforeUrl = useVersionImage(workspacePath, change.old, before, on);
  const afterUrl = useVersionImage(workspacePath, change.new, after, on);
  const [was, is] = [upright(before, turned), upright(after, turned)];
  const old = side(was, beforeUrl, broken, `Before: ${path}`, change.old);
  const now = side(is, afterUrl, broken, `After: ${path}`, change.new);

  const reading = was === "reading" || is === "reading";
  const drawn = isDrawn(old) || isDrawn(now);
  const pair = change.old !== null && change.new !== null;
  const said = binarySummary(typeof was === "object" ? was : null, typeof is === "object" ? is : null);
  const facts = [said.dimensions, said.size].filter(Boolean).join(" · ");
  const reason = drawn ? "" : whyNot(old, now);

  // The choice is every card's, and the two views differ in height: what is
  // under the pointer stays there while the cards above grow or shrink.
  const choose = (next: ImageView) => {
    const top = () => body.current?.getBoundingClientRect().top ?? 0;
    const was = top();
    flushSync(() => setView(next));
    const scroller = body.current?.closest("[data-diff-scroll]");
    if (scroller) scroller.scrollTop += top() - was;
  };

  return (
    <div ref={body} data-testid="review-binary" style={{ containerType: "inline-size" }}>
      <div className="flex min-h-9 items-center gap-3 py-1 pl-3 pr-1.5">
        {!reading ? (
          <StatusLine
            text={[said.kind, facts, reason].filter(Boolean).join(" · ")}
            render={() => (
              <>
                {said.kind && <span className="mr-3 text-octo-ivory">{said.kind}</span>}
                {facts && <span className="octo-tabular mr-3 font-mono text-[11.5px] text-octo-sage">{facts}</span>}
                {reason}
              </>
            )}
            className="text-[12px] text-octo-mute"
            box="octo-fade-in flex-1"
            tour={tourId("review-binary-summary")}
          />
        ) : (
          // Only a card being read says so, not the ones waiting off screen.
          // Faded in after a beat, so a read that lands at once never flashes it.
          on && (
            <span role="status" className="octo-fade-in text-[12px] text-octo-mute" style={{ animationDelay: "120ms" }}>
              Reading this file…
            </span>
          )
        )}
        <span className="ml-auto flex flex-none items-center gap-1">
          {isDrawn(old) && isDrawn(now) && <ImageViewControl tour={tourId("review-image-view")} view={view} onChange={choose} />}
          {drawn && (
            <IconAction
              icon={Maximize2}
              label="See it at the window's size"
              tour={tourId("review-image-enlarge")}
              // WebKit doesn't focus a button that is clicked, and the sheet
              // gives the focus back to whatever had it.
              onClick={(e) => { e.currentTarget.focus(); setLarge(true); }}
            />
          )}
        </span>
      </div>
      {(drawn || (reading && IMAGE_NAME.test(path))) && (
        <div className="bg-octo-well p-3" style={stage(pair && view !== "swipe")} data-testid="review-image-stage">
          <ImageVersions change={change} old={old} now={now} view={view} told={told} />
        </div>
      )}
      {large && (
        <ImageSheet
          path={path}
          facts={facts}
          onClose={() => setLarge(false)}
          onOpen={onOpen}
          onView={choose}
          {...{ change, old, now, view, told }}
        />
      )}
    </div>
  );
}

/** Why neither side is drawn, in one line; the side named when they differ. */
function whyNot(old: Side | null, now: Side | null): string {
  const [a, b] = [old, now].map((s) => (s && !isDrawn(s) ? s.why : ""));
  return a && b && a !== b ? `Before: ${a} After: ${b}` : b || a;
}

/** A side from what was read of it; null when the change has no such side, or
 *  while it is being read. */
function side(read: VersionRead | null, url: string | null, broken: ReadonlySet<string>, alt: string, ref: FileVersionRef | null): Side | null {
  if (read === null || read === "reading") return null;
  if (read === "gone") return { why: ref?.onDisk ? "The file on disk isn't the version in this diff." : "Git doesn't have this version any more." };
  if (read === "failed" || url === "failed") return { why: "This version couldn't be read." };
  if (broken.has(read.id)) return { why: `This Mac can't show this ${read.kind}.` };
  if (read.preview === "image") return { version: read, url, alt };
  return { why: noPreviewWhy(read) ?? "" };
}

function upright(read: VersionRead | null, turned: ReadonlySet<string>): VersionRead | null {
  return read !== null && typeof read === "object" && turned.has(read.id)
    ? { ...read, width: read.height, height: read.width }
    : read;
}
