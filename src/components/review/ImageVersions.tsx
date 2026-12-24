import { useRef, useState, type CSSProperties, type PointerEvent, type ReactNode, type UIEvent } from "react";
import { Columns2, SquareSplitHorizontal } from "lucide-react";
import { FOCUS_RING } from "../controls/Button";
import { SegmentedControl, type SegmentedOption } from "../controls/SegmentedControl";
import type { BinaryChange } from "../../lib/binaryChange";
import type { FileVersion } from "../../lib/ipc";
import type { ImageView } from "../../stores/reviewPrefsStore";

// How the two versions of an image are drawn (#1890): in a file's card
// (BinaryBody), and at the window's size (ImageSheet). Whoever draws them sets
// `--stage`, the height there is.

/** One side of the change: an image to draw (no `url` while it loads), or why
 *  there is none ("" when it was never an image). */
export type Side = Drawn | { why: string };
export interface Drawn {
  version: FileVersion;
  url: string | null;
  alt: string;
}
export const isDrawn = (s: Side | null): s is Drawn => s !== null && "version" in s;

/** What the webview says of an image once it has it. */
export interface Told {
  /** It can't decode it. */
  onBroken: (id: string) => void;
  /** It lies on its side: a photo's EXIF turns it, so the width its header
   *  declares is its height on screen. */
  onTurned: (id: string) => void;
}

const VIEWS: SegmentedOption<ImageView>[] = [
  { value: "sbs", label: "", icon: Columns2, ariaLabel: "Side by side", title: "Before and after, side by side" },
  { value: "swipe", label: "", icon: SquareSplitHorizontal, ariaLabel: "Swipe", title: "One over the other: drag the divider, or use ← →" },
];

/** Side by side, or a swipe. */
export function ImageViewControl({ view, onChange, tour }: { view: ImageView; onChange: (next: ImageView) => void; tour?: string }) {
  return <SegmentedControl<ImageView> size="sm" ariaLabel="How the two versions are shown" tour={tour} value={view} onChange={onChange} options={VIEWS} />;
}

/** What of it isn't the image's: its padding, and the "Before" line. */
const STAGE_CHROME = 48;

/** An image this small is a dot on the stage, so it is drawn as many whole
 *  times larger as make it about this wide, its pixels sharp. */
const SMALL = 72;
const SMALL_SHOWN = 144;

/** The size that holds every image drawn, so they share one scale: a larger
 *  image looks larger. */
interface Frame {
  width: number;
  height: number;
}
function frameOf(sides: (Side | null)[]): Frame {
  const all = sides.filter(isDrawn);
  return {
    width: Math.max(1, ...all.map((d) => d.version.width ?? 0)),
    height: Math.max(1, ...all.map((d) => d.version.height ?? 0)),
  };
}

/** How many whole times larger a frame is drawn. */
const step = ({ width, height }: Frame) => (Math.max(width, height) <= SMALL ? Math.floor(SMALL_SHOWN / Math.max(width, height)) : 1);

/** The frame on screen: as large as the room allows, never past its own size
 *  (or, for a small one, its step). At its actual size, one image pixel is one
 *  pixel of the screen, as when a screenshot was taken, however large it is. */
const size = (frame: Frame, actual: boolean): CSSProperties => ({
  aspectRatio: `${frame.width} / ${frame.height}`,
  width: actual
    ? `${frame.width / (window.devicePixelRatio || 1)}px`
    : `min(100%, ${frame.width * step(frame)}px, calc((var(--stage) - ${STAGE_CHROME}px) * ${frame.width / frame.height}))`,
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

interface VersionsProps {
  change: BinaryChange;
  old: Side | null;
  now: Side | null;
  view: ImageView;
  told: Told;
  /** At their actual size, to scroll over, rather than fitted. */
  actual?: boolean;
  /** The swipe's divider takes the keyboard as it appears. */
  autoFocus?: boolean;
}

/** The versions on their stage: one over the other to swipe, side by side, or
 *  the one there is. A side with no image says why. */
export function ImageVersions({ change, old, now, view, told, actual = false, autoFocus }: VersionsProps) {
  const pair = change.old !== null && change.new !== null;
  const frame = frameOf([old, now]);
  // Here, not in the swipe, which goes while a changed file is read again.
  const [at, setAt] = useState(50);
  if (isDrawn(old) && isDrawn(now) && view === "swipe") return <Swipe {...{ old, now, frame, told, actual, autoFocus, at, setAt }} />;
  return (
    <div className="octo-fade-in flex h-full gap-3">
      {([["Before", change.old, old], ["After", change.new, now]] as const).map(
        ([name, has, s]) =>
          has && (
            // A side still being read keeps its half.
            <figure key={name} className="m-0 flex min-w-0 flex-1 flex-col items-center gap-2">
              {pair && <figcaption className="octo-label leading-none">{name}</figcaption>}
              <Room actual={actual && isDrawn(s)}>
                {s === null ? null : isDrawn(s) ? (
                  <div className="relative m-auto flex-none" style={size(frame, actual)}>
                    <Picture of={s} frame={frame} told={told} place="inset-0 m-auto" />
                  </div>
                ) : (
                  <p className="m-auto max-w-[36ch] text-center text-[12px] leading-[1.5] text-octo-mute">{s.why || "Not an image."}</p>
                )}
              </Room>
            </figure>
          ),
      )}
    </div>
  );
}

/** Where an image has its place. One at its actual size can be larger: then it
 *  scrolls, or is dragged, and the version beside it goes along. */
function Room({ actual, children }: { actual: boolean; children: ReactNode }) {
  // Where the press began, and the scroll then: the image stays under the hand.
  const held = useRef({ x: 0, y: 0 });
  const press = (e: PointerEvent<HTMLDivElement>) => {
    // On the swipe, a drag is the divider's.
    if (e.button !== 0 || e.target instanceof HTMLInputElement) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    held.current = { x: e.clientX + e.currentTarget.scrollLeft, y: e.clientY + e.currentTarget.scrollTop };
  };
  const drag = (e: PointerEvent<HTMLDivElement>) => {
    // Only a press that began here: not one from the head that slid over.
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.scrollTo(held.current.x - e.clientX, held.current.y - e.clientY);
  };
  const together = (e: UIEvent<HTMLDivElement>) => {
    const { scrollLeft, scrollTop } = e.currentTarget;
    e.currentTarget.closest("[role=dialog]")?.querySelectorAll("[data-room]").forEach((room) => Object.assign(room, { scrollLeft, scrollTop }));
  };
  return (
    <div
      data-room
      className={`flex min-h-0 w-full flex-1 ${actual ? `cursor-grab overflow-auto active:cursor-grabbing ${FOCUS_RING}` : ""}`}
      {...(actual && { tabIndex: 0, role: "group", "aria-label": "The image at its actual size, to scroll", onPointerDown: press, onPointerMove: drag, onScroll: together })}
    >
      {children}
    </div>
  );
}

/** The two versions in one frame: the old one left of the divider, the new one
 *  right of it. The whole frame is the slider. */
function Swipe({ old, now, frame, told, actual, autoFocus, at, setAt }: {
  old: Drawn; now: Drawn; frame: Frame; told: Told; actual: boolean; autoFocus?: boolean; at: number; setAt: (at: number) => void;
}) {
  const box = size(frame, actual);
  return (
    <div className="octo-fade-in flex h-full flex-col items-center gap-2">
      <div aria-hidden className="octo-label flex max-w-full justify-between gap-3 leading-none" style={{ width: box.width, minWidth: "120px" }}>
        <span>Before</span>
        <span>After</span>
      </div>
      <Room actual={actual}>
        <div className="relative m-auto flex-none" style={box}>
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
            autoFocus={autoFocus}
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
      </Room>
    </div>
  );
}
