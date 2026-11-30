/** The quiet action shared by every secondary route in the genesis block
 *  (#1341): a serif phrase in a hairline frame, 6px radius, sage ink that
 *  turns ivory on hover. It replaces the underlined text link: nothing in
 *  the block is underlined. No brass, so the block keeps exactly one brass
 *  element, its CTA. A disabled one drops to mute ink; its `title` says why.
 *  The connect panel's actions (Use Claude Code, Use that key, Check again)
 *  use it too, in the block and in Settings › Models. */
export const GENESIS_ACTION_CLASS =
  "shrink-0 whitespace-nowrap rounded-md border border-octo-hairline px-2 py-px font-serif text-[12px] text-octo-sage transition-colors duration-[var(--dur-quick)] hover:border-octo-border-strong hover:text-octo-ivory focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass disabled:cursor-default disabled:text-octo-mute disabled:hover:border-octo-hairline disabled:hover:text-octo-mute";

/** An icon-only action on the desk's bar (Open a folder, Begin a new
 *  study): mute, ivory on hover, 30px square, 6px radius. It always carries
 *  a `title` and an `aria-label`. */
export const GENESIS_ICON_BUTTON_CLASS =
  "inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-md text-octo-mute transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-ivory focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass disabled:cursor-default disabled:opacity-60";

/** A mono chip (a recently closed project): an icon and a name in a
 *  hairline frame, 6px radius. */
export const GENESIS_CHIP_CLASS =
  "inline-flex items-center gap-1.5 rounded-md border border-octo-hairline px-2 py-1 font-mono text-[11px] text-octo-sage transition-colors duration-[var(--dur-quick)] hover:border-octo-border-strong hover:text-octo-ivory focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass";
