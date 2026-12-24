import { useState } from "react";
import { FileWarning } from "lucide-react";
import { ipc } from "../lib/ipc";
import { Button } from "./controls/Button";
import { formatBytes } from "../lib/formatBytes";
import { binarySummary, noPreviewWhy } from "../lib/binaryChange";
import { useFileVersion, useVersionImage } from "../hooks/useFileVersion";
import type { BinaryReason } from "../stores/editorStore";

interface Props {
  path: string;
  size: number;
  /** When the file last changed: an image is read again when it does. */
  mtime: number;
  reason: BinaryReason;
  /** An image is read only from inside it. */
  workspacePath: string;
}

export function EditorBinaryPane({ path, size, mtime, reason, workspacePath }: Props) {
  const name = path.split("/").pop() ?? path;
  // The file as it is on disk (#1890): what it is and, for an image, the image.
  const file = { path, id: null, onDisk: true };
  const read = useFileVersion(workspacePath, file, true, mtime);
  const url = useVersionImage(workspacePath, file, read, true);
  const [broken, setBroken] = useState<string | null>(null);
  // The image's size once upright: a photo's EXIF can turn it on its side.
  const [drawn, setDrawn] = useState<{ id: string; width: number; height: number } | null>(null);
  const version = typeof read === "object" && read ? { ...read, ...(drawn?.id === read.id && drawn) } : null;
  const said = version && binarySummary(null, version);
  const image = version && url && url !== "failed" && broken !== version.id ? url : null;
  // Until it is known, the pane says neither that it can't be shown nor why.
  const waiting = read === "reading" || (version?.preview === "image" && url === null);
  const message =
    reason === "unsupportedEncoding"
      ? "Unsupported text encoding — this file can't be edited as text."
      : version && broken === version.id
        ? `This Mac can't show this ${version.kind}.`
        : (version && noPreviewWhy(version)) ?? "This file can't be edited as text.";

  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 py-4 text-center">
      {image && (
        // Absolute, so the image's `max-h-full` has a definite height to be of.
        <div className="relative min-h-0 w-full flex-1">
          <img
            src={image}
            alt={name}
            decoding="async"
            draggable={false}
            onLoad={(e) => setDrawn({ id: version!.id, width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
            onError={() => setBroken(version!.id)}
            className="octo-checker octo-fade-in absolute inset-0 m-auto block max-h-full max-w-full outline outline-1 outline-octo-hairline"
          />
        </div>
      )}
      {!image && !waiting && (
        <span className="octo-label flex items-center gap-1.5">
          <span title="Binary file" className="flex items-center">
            <FileWarning size={12} strokeWidth={1.75} />
          </span>
          Binary
        </span>
      )}
      <span className="max-w-full flex-none truncate font-mono text-[13px] text-octo-ivory" title={path}>{name}</span>
      <span className="flex flex-none items-baseline gap-3 text-octo-mute">
        {said && <span className="text-[12px]">{said.kind}</span>}
        {said?.dimensions && <span className="font-mono text-[11px]">{said.dimensions}</span>}
        <span className="font-mono text-[11px]">{said?.size ?? formatBytes(size)}</span>
      </span>
      {!image && !waiting && <p className="max-w-sm text-[12px] text-octo-sage">{message}</p>}
      <div className="mt-1 flex flex-none items-center gap-2">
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
