/** The quiet link style shared by every secondary route under the genesis CTA:
 *  one ink (sage, ivory on hover) and one underline for all of them, so none
 *  outshouts the primary (#758). A disabled route drops to mute ink, so it
 *  reads as unavailable; its `title` says why. The connect panel's serif
 *  actions (Use Claude Code, Use that key, Check again) use it too, so the
 *  genesis block keeps exactly one brass element, its CTA. */
export const GENESIS_LINK_CLASS =
  "font-serif text-[12px] text-octo-sage underline decoration-octo-brass/40 underline-offset-2 transition-colors duration-[180ms] hover:text-octo-ivory hover:decoration-octo-brass disabled:cursor-default disabled:text-octo-mute disabled:hover:text-octo-mute disabled:hover:decoration-octo-brass/40";
