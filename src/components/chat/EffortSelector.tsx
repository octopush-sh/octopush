import { tourId } from "../../lib/tour/ids";
import { Gauge } from "lucide-react";
import { Selector } from "../controls/Selector";
import type { OptionItem } from "../controls/OptionList";
import { useChatStore, type Effort } from "../../stores/chatStore";

/** The three presets: a one-line help under each in the popover (spec §4.3),
 *  and as its tooltip, what the preset really sends. */
export const OPTIONS: (OptionItem<Effort> & { title: string })[] = [
  {
    value: "swift",
    label: "Swift",
    help: "Short answers, least reasoning.",
    title:
      "Swift · the least reasoning the model takes, never more than Standard: a lower effort, thinking never turned on · up to 8K output tokens · fastest and cheapest. A model without an effort setting, or one that thinks only with a budget, gets nothing extra.",
  },
  {
    value: "standard",
    label: "Standard",
    help: "The model's own default.",
    title:
      "Standard · the model's own default reasoning, with no effort or thinking setting sent · up to 32K output tokens · balanced (default)",
  },
  {
    value: "deep",
    label: "Deep",
    help: "Longest answers, most reasoning.",
    title:
      "Deep · the most reasoning the model takes: effort max, or high where max isn't offered, or a 24K thinking budget on models that use one · up to 64K output tokens · most thorough, slowest and costliest. A model with neither gets only the cap.",
  },
];

/**
 * The composer's effort selector (Atelier, refined, #1352; owner decision 4):
 * the value readable at rest (`Gauge` · Standard ⌄), the three presets one
 * click away in a popover. Each preset sets the turn's reasoning effort
 * (Swift low · Standard the model's default, nothing sent · Deep the model's
 * highest, `EFFORT_REASONING`) and its output-token cap (8k · 32k · 64k,
 * `EFFORT_MAX_TOKENS`).
 */
export function EffortSelector() {
  const effort = useChatStore((s) => s.effort);
  const setEffort = useChatStore((s) => s.setEffort);
  return (
    <Selector
      icon={Gauge}
      label="Effort"
      value={effort}
      options={OPTIONS}
      onChoose={setEffort}
      title="Effort: how much the model reasons, and how long it may answer"
      tour={tourId("talk-effort")}
    />
  );
}
