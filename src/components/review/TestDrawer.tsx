import { X } from "lucide-react";
import type { TestRunResult } from "../../lib/types";
import { ICON_BUTTON_CLASS } from "../controls/Button";

/** The test run's output (Atelier, refined, #1352): a card under the diff,
 *  its exit code as a mono chip (verdigris on a pass, rouge otherwise; the
 *  code itself says which), the output selectable. */
export function TestDrawer({ result, onClose }: { result: TestRunResult; onClose: () => void }) {
  const isPass = result.exitCode === 0;
  return (
    <div
      role="region"
      aria-label="Test output"
      className="octo-rise-in overflow-hidden rounded-card border border-octo-hairline-soft bg-octo-panel shadow-[var(--lift-soft)]"
    >
      <div className="flex h-10 items-center gap-2 pl-3.5 pr-1.5">
        <span className="text-[12.5px] font-semibold text-octo-ivory">Test output</span>
        <span
          className={`rounded-control bg-octo-panel-2 px-[7px] py-[2px] font-mono text-[11px] ${
            isPass ? "text-octo-verdigris" : "text-octo-rouge"
          }`}
        >
          exit {result.exitCode}
        </span>
        <button type="button" onClick={onClose} aria-label="Dismiss" title="Dismiss (Esc)" className={`${ICON_BUTTON_CLASS} ml-auto`}>
          <X size={15} aria-hidden />
        </button>
      </div>
      <div className="octo-selectable max-h-56 select-text overflow-y-auto border-t border-octo-hairline-soft px-3.5 py-2.5">
        {result.stdout && <pre className="m-0 whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed text-octo-ivory">{result.stdout}</pre>}
        {result.stderr && <pre className="m-0 whitespace-pre-wrap font-mono text-[11.5px] leading-relaxed text-octo-rouge">{result.stderr}</pre>}
        {!result.stdout && !result.stderr && <p className="m-0 text-[12.5px] text-octo-mute">No output.</p>}
      </div>
    </div>
  );
}
