import { FileWarning } from "lucide-react";
import { ipc } from "../lib/ipc";
import { Button } from "./controls/Button";
import { formatBytes } from "../lib/formatBytes";
import type { BinaryReason } from "../stores/editorStore";

interface Props {
  path: string;
  size: number;
  reason: BinaryReason;
}

export function EditorBinaryPane({ path, size, reason }: Props) {
  const name = path.split("/").pop() ?? path;
  const message =
    reason === "unsupportedEncoding"
      ? "Unsupported text encoding — this file can't be edited as text."
      : "This file can't be edited as text.";

  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center">
      <span className="octo-label flex items-center gap-1.5">
        <span title="Binary file" className="flex items-center">
          <FileWarning size={12} strokeWidth={1.75} />
        </span>
        Binary
      </span>
      <span className="font-mono text-[13px] text-octo-ivory">{name}</span>
      <span className="font-mono text-[11px] text-octo-mute">{formatBytes(size)}</span>
      <p className="max-w-sm text-[12px] text-octo-sage">{message}</p>
      <div className="mt-1 flex items-center gap-2">
        {/* Two everyday actions side by side: ghost castings (§3.8). */}
        <Button variant="ghost" onClick={() => ipc.revealInFinder(path)}>
          Reveal in Finder
        </Button>
        <Button variant="ghost" onClick={() => ipc.openFileInSystem(path)}>
          Open in system
        </Button>
      </div>
    </div>
  );
}
