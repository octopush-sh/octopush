import { useId, useRef, useState, type KeyboardEvent } from "react";
import { PanelTop, Server, SquareTerminal, Table, type LucideIcon } from "lucide-react";
import { ticketLine, ticketTitle, type ProjectTemplateCard, type TemplateIcon } from "../lib/projectTemplate";

/** The icon each key a template names stands for. Never a path or markup. */
const ICONS: Record<TemplateIcon, LucideIcon> = {
  "panel-top": PanelTop,
  "square-terminal": SquareTerminal,
  server: Server,
  table: Table,
};

/** How many tickets the gallery holds while it reads them. */
const PLACEHOLDERS = 4;

const TICKET =
  "octo-rise-in flex min-h-[76px] flex-col gap-1.5 rounded-[10px] border px-3 pb-2.5 pt-3 text-left transition-colors duration-[var(--dur-quick)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass";

interface Props {
  status: "idle" | "loading" | "ready" | "failed";
  cards: ProjectTemplateCard[];
  /** The chosen template's id, or null. */
  chosen: string | null;
  /** Choose a template, or clear it (null). */
  onChoose: (id: string | null) => void;
  disabled?: boolean;
}

/**
 * The genesis block's template row (#1320, Moment 3; under the desk since
 * #1341): one mono eyebrow over four tickets, two by two when narrow. A
 * ticket is an icon, a name and how it ends; the chosen one takes the
 * selected skin and a brass icon, the only brass a ticket carries. Choosing
 * one writes its sentence in the prompt (`GenesisPrompt`). A ticket whose
 * toolchain is missing is mute, out of the tab order, and says what it needs.
 * The tickets are a radio group: the arrow keys move between them, Space or a
 * click chooses (choosing the chosen one again clears it), Escape clears.
 * While the cards are read, four hairline placeholders hold their place; a
 * failed read draws no row at all.
 */
export function TemplateTickets({ status, cards, chosen, onChoose, disabled = false }: Props) {
  const eyebrow = useId();
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const usable = cards.filter((c) => c.ready);
  // One tab stop for the group: the last ticket focused, else the chosen one,
  // else the first that can be chosen.
  const [stop, setStop] = useState<string | null>(null);
  const tabStop = [stop, chosen, usable[0]?.id].find((id) => id && usable.some((c) => c.id === id)) ?? null;

  if (status === "failed" || (status === "ready" && cards.length === 0)) return null;
  const loading = status !== "ready";

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && chosen) {
      e.preventDefault();
      e.stopPropagation();
      onChoose(null);
      return;
    }
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step || usable.length === 0) return;
    e.preventDefault();
    const at = usable.findIndex((c) => refs.current[c.id] === document.activeElement);
    const next = usable[(at + step + usable.length) % usable.length];
    setStop(next.id);
    refs.current[next.id]?.focus();
  };

  return (
    <div data-tour="genesis-templates" className="mt-7">
      <p id={eyebrow} className="m-0 font-mono text-[9px] uppercase tracking-[0.25em] text-octo-mute">
        Start from a template
      </p>
      <div
        role="radiogroup"
        aria-labelledby={eyebrow}
        aria-busy={loading || undefined}
        onKeyDown={onKeyDown}
        className="mt-2.5 grid grid-cols-2 gap-2 min-[620px]:grid-cols-4"
      >
        {loading
          ? Array.from({ length: PLACEHOLDERS }, (_, i) => (
              <div key={i} aria-hidden className="min-h-[76px] rounded-[10px] border border-octo-hairline" />
            ))
          : cards.map((card, i) => {
              const Icon = ICONS[card.icon] ?? PanelTop;
              const checked = card.id === chosen;
              const off = !card.ready;
              const skin = checked
                ? "border-[color:var(--brass-dim)] bg-[var(--brass-ghost)] text-octo-ivory"
                : off
                  ? "cursor-default border-octo-hairline text-octo-mute"
                  : "border-octo-hairline text-octo-ivory hover:border-octo-border-strong hover:bg-octo-panel";
              return (
                <button
                  key={card.id}
                  ref={(el) => {
                    refs.current[card.id] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  aria-disabled={off || disabled || undefined}
                  aria-label={`${card.name}, ${ticketLine(card)}`}
                  title={ticketTitle(card)}
                  tabIndex={off || card.id !== tabStop ? -1 : 0}
                  data-template={card.id}
                  onFocus={() => !off && setStop(card.id)}
                  onClick={() => {
                    if (off || disabled) return;
                    onChoose(checked ? null : card.id);
                  }}
                  className={`${TICKET} ${skin}`}
                  style={{ animationDelay: `calc(var(--stagger-step) * ${i})` }}
                >
                  <span className="flex items-center gap-2 text-[13px]">
                    <Icon
                      size={14}
                      aria-hidden
                      className={`shrink-0 transition-colors duration-[var(--dur-quick)] ${checked ? "text-octo-brass" : "text-octo-mute"}`}
                    />
                    <span className="min-w-0 truncate">{card.name}</span>
                  </span>
                  <span className={`text-[11px] leading-[1.35] ${off ? "text-octo-mute" : "text-octo-sage"}`}>{ticketLine(card)}</span>
                </button>
              );
            })}
      </div>
    </div>
  );
}
