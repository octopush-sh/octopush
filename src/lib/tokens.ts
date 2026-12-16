// Typed mirror of the CSS theme tokens defined in src/styles.css.
//
// Prefer Tailwind utility classes (bg-octo-onyx, text-octo-brass, etc.) for
// component styling — they generate the same CSS variables. Reach for this
// module only when you need a value in JS (inline styles from runtime state,
// configuring a third-party lib like xterm or recharts).
//
// Source of truth: docs/design-system.md

export const tokens = {
  // Surfaces
  onyx: "#0c0a08",
  panel: "#14110d",
  panel2: "#1a160f",
  hairline: "#2a2419",
  // A card's own edge and the lines between chrome regions (Atelier, refined,
  // #1352). Atelier's hairline is already quiet on panel, so it is the same
  // value here; themeStore.deriveRefinedTokens solves it per theme.
  hairlineSoft: "#2a2419",
  // The surface ladder (owner, 2026-12-01): atelier's answers, derived per
  // theme by themeStore.deriveSurfaceLadder. Chrome is `bg` and the card is
  // `panel`; the well, the Companion and a card's head sit on the line
  // between them (the well a step deeper than the chrome on onyx).
  chrome: "#0c0a08",
  companion: "#080706",
  well: "#040303",
  cardHead: "#0a0907",
  card: "#14110d",
  cardEdge: "rgba(244, 236, 219, 0.065)",

  // Brass — the single accent
  brass: "#d4a574",
  brassHi: "#e8c39a",
  brassDim: "rgba(212, 165, 116, 0.4)",
  brassGhost: "rgba(212, 165, 116, 0.08)",
  brassLine: "rgba(212, 165, 116, 0.55)",
  brassQuiet: "rgba(212, 165, 116, 0.22)",

  // The ink button (the everyday primary): text as ground, bg as label.
  inkFill: "#f4ecdb",
  inkOn: "#0c0a08",

  // Text
  ivory: "#f4ecdb",
  sage: "#95897a",
  mute: "#8c7f6c",

  // Status
  verdigris: "#8fc9a8",
  rouge: "#d18b8b",
  // Amber — distinct from brass: warning/caution, never the accent.
  warning: "#dfae4a",

  // State hues. The editor also inks types (blue) and constants (purple)
  // with them; see lib/syntaxPalette.ts.
  stateBlue: "#7a9cb8",
  statePurple: "#a888b8",
} as const;

/**
 * Vellum (light) values of the inks the editor's syntax palette uses beyond
 * the text ramp and brass. Each clears WCAG AA (4.5:1) on every Vellum surface.
 *
 * `stateBlue` / `statePurple` have no ThemeConfig field: themeStore picks
 * these on a light ground and the `tokens` values on a dark one. `verdigris`
 * and `warning` ARE ThemeConfig fields (`success` / `warning` in
 * src-tauri/src/theme.rs) and are mirrored here only for the contrast test;
 * a drift test keeps them equal to theme.rs.
 */
export const vellumInks = {
  stateBlue: "#2f5a7e",
  statePurple: "#6a4682",
  verdigris: "#246f47",
  warning: "#7f5300",
} as const;

/**
 * The ANSI inks xterm starts from on the terminal's other ground (Atelier,
 * refined, #1352, spec §2.2 and §3.11): the solved set of the opposite ground,
 * because a theme's own accent and muted inks fail on its inverted ground
 * (atelier's mute on ivory is 3.3:1). `light` is Vellum's (its danger,
 * text_dim, text_muted and accent from theme.rs, and `vellumInks`), for the
 * light ground a dark theme turns to; `dark` is the Onyx set, for the dark
 * ground Vellum turns to. `lib/xtermTheme.ts` · `otherGroundPalette` then
 * solves each against the theme's actual ground, so every theme clears AA.
 * The literals are held to theme.rs by themePalette.drift.test.ts.
 */
export const terminalGroundInks = {
  light: {
    red: "#b33024",
    green: vellumInks.verdigris,
    yellow: vellumInks.warning,
    blue: vellumInks.stateBlue,
    magenta: vellumInks.statePurple,
    dim: "#6d5e4b",
    faint: "#6f5f4a",
    cursor: "#91522c",
  },
  dark: {
    red: tokens.rouge,
    green: tokens.verdigris,
    yellow: tokens.warning,
    blue: tokens.stateBlue,
    magenta: tokens.statePurple,
    dim: tokens.sage,
    faint: tokens.mute,
    cursor: tokens.brass,
  },
} as const;

/** The state hues for a theme, by whether its ground is dark. */
export function stateInks(dark: boolean): { stateBlue: string; statePurple: string } {
  const src = dark ? tokens : vellumInks;
  return { stateBlue: src.stateBlue, statePurple: src.statePurple };
}

export const fonts = {
  serif: '"Spectral", "Iowan Old Style", "Times New Roman", serif',
  sans: '-apple-system, "Helvetica Neue", sans-serif',
  mono: '"JetBrains Mono", "SF Mono", monospace',
} as const;

export const ease = {
  octo: "cubic-bezier(0.2, 0.8, 0.3, 1)",
} as const;

/** Talk's terminal seat (mirrors `--talk-*` in styles.css; see TalkSeat). */
export const talkSeat = {
  chatMin: "44rem",
  seatMin: "21rem",
  chatFloor: "18rem",
} as const;

/** Talk composer's room (#1714; mirrors `--composer-*` in styles.css; see
 *  `lib/composerRoom.ts`). The draft's floor is one line (`minH`); it grows
 *  with its text up to `autoShare` of the canvas's height and scrolls after
 *  that; a height dragged on its top edge goes up to `maxShare`; the
 *  expanded draft takes `sheetShare` of the canvas's height. */
export const composerRoom = {
  minH: "52px",
  autoShare: "0.45",
  maxShare: "0.7",
  sheetShare: "0.85",
} as const;

/** The terminal's curated monospace faces (Settings › Appearance › Terminal),
 *  by key: the key is the stored choice and names the face's token in
 *  styles.css, `--font-face-<key>`, which holds it as a font-family value.
 *  Display names only here; the CSS lives in the stylesheet. JetBrains Mono
 *  is the default, then the two faces macOS ships, then the rest. */
export const terminalFaces = {
  "jetbrains-mono": "JetBrains Mono",
  "sf-mono": "SF Mono",
  menlo: "Menlo",
  monaco: "Monaco",
  "fira-code": "Fira Code",
  "cascadia-code": "Cascadia Code",
  "ibm-plex-mono": "IBM Plex Mono",
  "source-code-pro": "Source Code Pro",
  hack: "Hack",
  iosevka: "Iosevka",
  "geist-mono": "Geist Mono",
  "roboto-mono": "Roboto Mono",
  inconsolata: "Inconsolata",
  "berkeley-mono": "Berkeley Mono",
} as const;
export type TerminalFaceKey = keyof typeof terminalFaces;
export const TERMINAL_FACE_KEYS = Object.keys(terminalFaces) as TerminalFaceKey[];

/** The padding inside a session's pane, by density (mirrors
 *  `--terminal-pad-{y,x}-*` in styles.css), and the session header's line
 *  (`--session-header-h`, `lib/sessionHeader.ts` · `SESSION_HEADER_PX`). */
export const terminalPad = {
  compact: { y: "6px", x: "10px" },
  comfortable: { y: "12px", x: "18px" },
  roomy: { y: "20px", x: "30px" },
  sessionHeader: "30px",
} as const;

/** Shell spacing (mirrors `--shell-*` in styles.css): `<main>`'s inset from
 *  the rail and the Companion, the gap between the ContextHeader, the mode
 *  band and the canvas, and the canvas's bottom padding. */
export const shell = {
  gutter: "8px",
  stack: "8px",
  foot: "8px",
} as const;

/** Radii (mirrors `--radius-*` in styles.css; `rounded-control` and so on):
 *  controls 6px, never a pill; a segmented tray 8px; popovers and small cards
 *  10px; cards 12px; sheets 14px. */
export const radius = {
  control: "6px",
  tray: "8px",
  pop: "10px",
  card: "12px",
  sheet: "14px",
} as const;

/** The shell's two bars (mirrors `--bar-h` / `--status-h` in styles.css). */
export const bars = {
  bar: "44px",
  status: "24px",
  /** The window controls' room (`--window-controls-w`, #1402): where content
   *  at the top of the window starts, clear of the traffic lights. */
  windowControls: "84px",
  /** The window bar's left track's fallback floor (`--bar-left-floor`); the
   *  bar measures the real one (`lib/barFloor.ts`). */
  leftFloor: "420px",
  /** The branch fact's icon box, its least width (`--bar-fact-min`). */
  factMin: "32px",
  /** The most the project takes in the bar (`--bar-project-max`). */
  projectMax: "168px",
} as const;

/** The Settings content column (mirrors `--settings-content` in styles.css):
 *  the one max width every Settings pane renders in. */
export const settingsContent = "720px";

export const dur = {
  quick: 220,
  standard: 280,
  slow: 320,
  reveal: 600,
} as const;

export type Token = keyof typeof tokens;
export type Font = keyof typeof fonts;
