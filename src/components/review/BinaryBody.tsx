import { useRef, useState, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { Columns2, Maximize2, SquareSplitHorizontal } from "lucide-react";
import { IconAction } from "../controls/Button";
import { SegmentedControl, type SegmentedOption } from "../controls/SegmentedControl";
import { StatusLine } from "../StatusLine";
import { useFileVersion, useNearScreen, useVersionImage, type VersionRead } from "../../hooks/useFileVersion";
import { binarySummary, noPreviewWhy, type BinaryChange } from "../../lib/binaryChange";
import type { FileVersion, FileVersionRef } from "../../lib/ipc";
import { tourId } from "../../lib/tour/ids";
import { useReviewPrefs, type ImageView } from "../../stores/reviewPrefsStore";

/** The stage's height follows the card's width (`cqw`, of the body) and the
 *  window, never the image in it: so it has room for a full window's
 *  screenshot, and no card changes size as images come and go. Two halves side
 *  by side are each half as wide, so they need about half the height. */
const stage = (halves: boolean) =>
  ({ "--stage": `clamp(368px, ${halves ? 36 : 68}cqw, min(62vh, 760px))`, height: "var(--stage)" }) as CSSProperties;
/** What of it isn't the image's: its padding, and the "Before" line. */
const STAGE_CHROME = 48;

/** An image this small is a dot on the stage, so it is drawn as many whole
 *  times larger as make it about this wide, its pixels sharp. */
const SMALL = 72;
const SMALL_SHOWN = 144;

const VIEWS: SegmentedOption<ImageView>[] = [
  { value: "sbs", label: "", icon: Columns2, ariaLabel: "Side by side", title: "Before and after, side by side" },
  { value: "swipe", label: "", icon: SquareSplitHorizontal, ariaLabel: "Swipe", title: "One over the other: drag the divider, or use ← →" },
];

/** Names that promise an image, so its room is there before it is read. */
const IMAGE_NAME = /\.(png|jpe?g|gif|webp|avif|bmp|ico|tiff?|hei[cf])$/i;

/** One side of the change: an image to draw (no `url` while it loads), or why
 *  there is none ("" when it was never an image). */
type Side = Drawn | { why: string };
interface Drawn {
  version: FileVersion;
  url: string | null;
  alt: string;
}
const isDrawn = (s: Side | null): s is Drawn => s !== null && "version" in s;

/** What the webview says of an image once it has it. */
interface Told {
  /** It can't decode it. */
  onBroken: (id: string) => void;
  /** It lies on its side: a photo's EXIF turns it, so the width its header
   *  declares is its height on screen. */
  onTurned: (id: string) => void;
}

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
  const on = useNearScreen(body) && !collapsed;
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
  const frame = frameOf([old, now].filter(isDrawn));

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
          {isDrawn(old) && isDrawn(now) && (
            <SegmentedControl<ImageView>
              size="sm"
              ariaLabel="How the two versions are shown"
              tour={tourId("review-image-view")}
              value={view}
              onChange={choose}
              options={VIEWS}
            />
          )}
          {drawn && onOpen && <IconAction icon={Maximize2} label="Open in the editor" onClick={onOpen} />}
        </span>
      </div>
      {(drawn || (reading && IMAGE_NAME.test(path))) && (
        <div className="bg-octo-well p-3" style={stage(pair && view !== "swipe")} data-testid="review-image-stage">
          {isDrawn(old) && isDrawn(now) && view === "swipe" ? (
            <Swipe old={old} now={now} frame={frame} told={told} />
          ) : (
            <div className="octo-fade-in flex h-full gap-3">
              {([["Before", change.old, old], ["After", change.new, now]] as const).map(
                ([name, has, s]) =>
                  has && (
                    // A side still being read keeps its half.
                    <figure key={name} className="m-0 flex min-w-0 flex-1 flex-col items-center gap-2">
                      {pair && <figcaption className="octo-label leading-none">{name}</figcaption>}
                      <div className="flex min-h-0 w-full flex-1 items-center justify-center">
                        {s === null ? null : isDrawn(s) ? (
                          <div className="relative" style={fit(frame)}>
                            <Picture of={s} frame={frame} told={told} place="inset-0 m-auto" />
                          </div>
                        ) : (
                          <p className="m-0 max-w-[36ch] text-center text-[12px] leading-[1.5] text-octo-mute">
                            {s.why || "Not an image."}
                          </p>
                        )}
                      </div>
                    </figure>
                  ),
              )}
            </div>
          )}
        </div>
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

/** The size that holds every image drawn, so they share one scale: a larger
 *  image looks larger. */
interface Frame {
  width: number;
  height: number;
}
function frameOf(all: Drawn[]): Frame {
  return {
    width: Math.max(1, ...all.map((d) => d.version.width ?? 0)),
    height: Math.max(1, ...all.map((d) => d.version.height ?? 0)),
  };
}

/** How many whole times larger a frame is drawn. */
const step = ({ width, height }: Frame) => (Math.max(width, height) <= SMALL ? Math.floor(SMALL_SHOWN / Math.max(width, height)) : 1);

/** The frame on screen: as large as the room allows, never past its own size
 *  (or, for a small one, its step). */
const fit = (frame: Frame) => ({
  aspectRatio: `${frame.width} / ${frame.height}`,
  width: `min(100%, ${frame.width * step(frame)}px, calc((var(--stage) - ${STAGE_CHROME}px) * ${frame.width / frame.height}))`,
});

/** An image taking its share of the frame: from the top left when it lies over
 *  the other version, in the middle when it stands beside it. The checker shows
 *  through where it is transparent, and a hairline says where it ends. */
function Picture({ of: { version: v, url, alt }, frame, told, place = "left-0 top-0" }: { of: Drawn; frame: Frame; told: Told; place?: string }) {
  if (!url) return null;
  return (
    <img
      src={url}
      alt={alt}
      decoding="async"
      draggable={false}
      className={`octo-checker octo-fade-in absolute ${place} block max-w-none outline outline-1 outline-octo-hairline`}
      style={{
        width: `${((v.width ?? 0) / frame.width) * 100}%`,
        height: `${((v.height ?? 0) / frame.height) * 100}%`,
        imageRendering: step(frame) > 1 ? "pixelated" : undefined,
      }}
      onLoad={(e) => {
        const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
        if (w !== h && w === v.height && h === v.width) told.onTurned(v.id);
      }}
      onError={() => told.onBroken(v.id)}
    />
  );
}

/** The two versions in one frame: the old one left of the divider, the new one
 *  right of it. The whole frame is the slider. */
function Swipe({ old, now, frame, told }: { old: Drawn; now: Drawn; frame: Frame; told: Told }) {
  const [at, setAt] = useState(50);
  return (
    <div className="octo-fade-in flex h-full flex-col items-center gap-2">
      <div aria-hidden className="octo-label flex justify-between gap-3 leading-none" style={{ width: fit(frame).width, minWidth: "120px" }}>
        <span>Before</span>
        <span>After</span>
      </div>
      <div className="flex min-h-0 w-full flex-1 items-center justify-center">
        <div className="relative" style={fit(frame)}>
          <div className="absolute inset-0" style={{ clipPath: `inset(0 ${100 - at}% 0 0)` }}>
            <Picture of={old} frame={frame} told={told} />
          </div>
          <div className="absolute inset-0" style={{ clipPath: `inset(0 0 0 ${at}%)` }}>
            <Picture of={now} frame={frame} told={told} />
          </div>
          <input
            type="range"
            min={0}
            max={100}
            value={at}
            onChange={(e) => setAt(Number(e.target.value))}
            aria-label="Divider between the old and the new version"
            aria-valuetext={`${at}% old, ${100 - at}% new`}
            className="octo-swipe peer absolute inset-0 z-10"
          />
          <span
            aria-hidden
            className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-octo-ivory ring-1 ring-octo-onyx peer-focus-visible:bg-octo-brass"
            style={{ left: `${at}%` }}
          />
        </div>
      </div>
    </div>
  );
}
