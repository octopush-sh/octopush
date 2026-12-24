import { useId, useState } from "react";
import { CircleHelp } from "lucide-react";
import { tourId } from "../lib/tour/ids";
import { IconAction } from "./controls/Button";
import { Listbox } from "./controls/Listbox";
import { Reveal } from "./primitives/Reveal";
import { Stat } from "./settings/shared";
import { StatusLine } from "./StatusLine";
import { reportTime, statusReport } from "../lib/statusReport";
import {
  productionCards,
  productionComparison,
  productionNotes,
  type MergeRead,
  type ProductionScope,
} from "../lib/production";
import type { Named, ProductionMetrics } from "../lib/types";

interface Props {
  metrics: ProductionMetrics | null;
  /** Why they couldn't be read; the Logbook under them stands on its own. */
  error: string | null;
  crews: Named[];
  /** The crew they are of, "" for every crew. */
  crew: string;
  onCrew: (id: string) => void;
  /** This visit's read of GitHub, project by project. */
  read: MergeRead & { total: number; done: number };
  scope: ProductionScope;
  /** The period's length in words ("30 days"), for the change against it. */
  period: string;
}

/**
 * The production metrics (#1869) at the top of the Logbook: throughput, lead
 * time and cost per shipped change, as Usage draws its headline figures. No
 * headline of its own, and no figure from fewer than five missions.
 */
export function ProductionSummary({ metrics, error, crews, crew, onCrew, read, scope, period }: Props) {
  const [explained, setExplained] = useState(false);
  const definitions = useId();
  const cards = metrics ? productionCards(metrics.current, read, scope) : [];
  const comparison = metrics && productionComparison(metrics, read, period);
  const options = crew && !crews.some((c) => c.id === crew) ? [...crews, { id: crew, name: "The chosen crew" }] : crews;
  return (
    <section aria-label="Production" data-tour={tourId("logbook-production")} className="octo-fade-in mt-5">
      <div className="flex min-h-[30px] flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="octo-label">Production</h2>
        <span className="text-[12px] text-octo-mute">Archived missions count here; the list below leaves them out.</span>
        <span className="ml-auto flex items-center gap-2">
          {metrics && (
            <IconAction
              icon={CircleHelp}
              label="What these figures mean"
              aria-expanded={explained}
              aria-controls={definitions}
              onClick={() => setExplained((v) => !v)}
            />
          )}
          {options.length > 0 && (
            <Listbox
              ariaLabel="Crew"
              className="w-[220px]"
              value={crew}
              onChange={onCrew}
              options={[{ value: "", label: "Every crew" }, ...options.map((c) => ({ value: c.id, label: c.name }))]}
            />
          )}
        </span>
      </div>
      {error && (
        <StatusLine
          text={error}
          copy={() => statusReport(error, [["Where", "Logbook · production"], ["Time", reportTime(Date.now())]])}
          box="mt-2"
          className="text-[12.5px] leading-[1.5] text-octo-sage"
        />
      )}
      {metrics && (
        <>
          <div className="mt-2 grid grid-cols-3 gap-2.5">
            {cards.map((c) => (
              <Stat
                key={c.key}
                label={c.label}
                value={c.value}
                title={c.title}
                testId={`production-${c.key}`}
                note={c.notes.map((n) => (
                  <span key={n} className="block">
                    {n}
                  </span>
                ))}
              />
            ))}
          </div>
          <Reveal open={explained} id={definitions}>
            <dl className="mt-2.5 space-y-1.5 text-[12px] leading-[1.5]">
              {cards.map((c) => (
                <div key={c.key}>
                  <dt className="inline font-medium text-octo-ivory">{c.label}.</dt>{" "}
                  <dd className="inline text-octo-sage">{c.title}</dd>
                </div>
              ))}
            </dl>
          </Reveal>
          <p role="status" className="mt-2.5 text-[12.5px] leading-[1.5] text-octo-sage empty:hidden">
            {read.reading
              ? `Reading merges…${read.total > 1 ? ` ${read.done} of ${read.total} projects` : ""}`
              : comparison}
          </p>
          {productionNotes(metrics, read, { ...scope, before: period }).map((n) => (
            <p key={n} className="mt-1.5 text-[12px] leading-[1.5] text-octo-mute">
              {n}
            </p>
          ))}
        </>
      )}
    </section>
  );
}
