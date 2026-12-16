import { useLayoutEffect, useState, type RefObject } from "react";

/** The size of the canvas an element sits in: its closest
 *  `[data-talk-canvas]` ancestor (Talk's column, `ChatView`), kept current
 *  as it resizes. Where there is none, or it has no layout yet, the window's
 *  size stands in. */
export function useCanvasBox(ref: RefObject<HTMLElement | null>): { w: number; h: number } {
  const [box, setBox] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useLayoutEffect(() => {
    const canvas = ref.current?.closest<HTMLElement>("[data-talk-canvas]") ?? null;
    const read = () => {
      const w = canvas?.clientWidth || window.innerWidth;
      const h = canvas?.clientHeight || window.innerHeight;
      setBox((b) => (b.w === w && b.h === h ? b : { w, h }));
    };
    read();
    const observer = canvas && typeof ResizeObserver !== "undefined" ? new ResizeObserver(read) : null;
    if (canvas) observer?.observe(canvas);
    window.addEventListener("resize", read);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", read);
    };
  }, [ref]);
  return box;
}
