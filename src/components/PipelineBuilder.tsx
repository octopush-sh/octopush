import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  Panel,
  MarkerType,
  useNodesState,
  useEdgesState,
  useReactFlow,
  type Connection,
  type Node,
  type OnBeforeDelete,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Undo2, Redo2, Network, X, Download, Copy } from "lucide-react";
import { copyCrewJson, exportCrewFile, openDroppedCrew } from "../lib/crew";
import { ipc, type CrewReport, type PipelineWithStages, type Role } from "../lib/ipc";
import { useCrewTurns, withTurns } from "../hooks/useCrewTurns";
import { usePipelineStore } from "../stores/pipelineStore";
import { useRolesStore } from "../stores/rolesStore";
import { RoleEditor } from "./RoleEditor";
import { tokens } from "../lib/tokens";
import { Button, FOCUS_RING } from "./controls/Button";
import { iconButtonClass, toneButtonClass } from "../lib/directStyles";
import { StageNode } from "./builder/StageNode";
import { FlowEdge, LoopEdge } from "./builder/edges";
import { NodePalette, ARCHETYPE_DND_MIME } from "./builder/NodePalette";
import { StageInspector, type LoopState } from "./builder/StageInspector";
import type { StageRecord } from "./builder/TrackRecord";
import { BuilderProvider } from "./builder/BuilderContext";
import { CrewTurnsLine } from "./builder/CrewTurnsLine";
import { FIT_PADDING, flowColorMode, NODE_DRAG_THRESHOLD } from "./builder/flowTheme";
import { useThemeStore } from "../stores/themeStore";
import {
  draftToGraph,
  graphToStageDrafts,
  validateGraph,
  newStageData,
  newId,
  loopEdge,
  flowAncestors,
  archetypeFor,
  isReviewArchetype,
  stageLabel,
  tidyLayout,
  reconnectAllowed,
  type StageNode as StageNodeT,
  type StageEdge,
  type StageNodeData,
} from "./builder/graph";
import {
  createHistory,
  pushSnapshot,
  undo as undoHistory,
  redo as redoHistory,
  canUndo,
  canRedo,
  type GraphSnapshot,
} from "./builder/history";

const nodeTypes = { stage: StageNode };

/** Why Save waits on an unnamed crew: its title, and the line beside it. */
const NAME_TO_SAVE = "Name the pipeline to save it";

/** A quiet action whose ink turns rouge under the pointer (Delete). */
const QUIET_DANGER = `inline-flex h-7 shrink-0 items-center justify-center whitespace-nowrap rounded-control border border-transparent px-2.5 font-sans text-[12.5px] font-medium text-octo-sage transition-[color,background-color] duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:bg-octo-panel-2 hover:text-octo-rouge ${FOCUS_RING}`;
const edgeTypes = { flow: FlowEdge, loop: LoopEdge };
const defaultEdgeOptions = {
  markerEnd: { type: MarkerType.ArrowClosed, color: tokens.brass, width: 14, height: 14 },
};

interface Props {
  /** null = compose a new pipeline; a loaded pipeline = edit (builtins fork on save). */
  pipeline: PipelineWithStages | null;
  onClose: () => void;
}

/** Below this builder width the stage inspector docks under the flow, not
 *  beside it: 320px of dock beside a graph narrower than this leaves it a
 *  sliver (a 960px window with the rail and the Companion open). */
export const STACK_DOCK_BELOW = 640;

export function PipelineBuilder(props: Props) {
  // screenToFlowPosition / deleteElements need the provider context.
  return (
    <ReactFlowProvider>
      <BuilderInner {...props} />
    </ReactFlowProvider>
  );
}

function BuilderInner({ pipeline, onClose }: Props) {
  const isBuiltin = pipeline?.pipeline.isBuiltin ?? false;
  const save = usePipelineStore((s) => s.save);
  const remove = usePipelineStore((s) => s.remove);

  // Load roles so the palette and graph derive from live data.
  useEffect(() => {
    void useRolesStore.getState().load();
  }, []);
  const rf = useReactFlow<StageNodeT, StageEdge>();
  const colorMode = flowColorMode(useThemeStore((s) => s.theme?.bg));
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [paletteOpen, setPaletteOpen] = useState(true);
  const [tidying, setTidying] = useState(false);

  // The minimap is a luxury; below this canvas width it yields the corner.
  const MINIMAP_MIN_CANVAS = 560;
  const [canvasWidth, setCanvasWidth] = useState(Number.POSITIVE_INFINITY);
  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => setCanvasWidth(entries[0].contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const miniMapShown = canvasWidth >= MINIMAP_MIN_CANVAS;

  const tidyTimer = useRef<number | null>(null);
  useEffect(() => () => { if (tidyTimer.current !== null) window.clearTimeout(tidyTimer.current); }, []);

  const [name, setName] = useState(() =>
    pipeline ? (isBuiltin ? `${pipeline.pipeline.name} (custom)` : pipeline.pipeline.name) : "",
  );
  const [description, setDescription] = useState(pipeline?.pipeline.description ?? "");

  const initial = useMemo(() => draftToGraph(pipeline), [pipeline]);
  const [nodes, setNodes, onNodesChange] = useNodesState<StageNodeT>(initial.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<StageEdge>(initial.edges);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Cascades click-to-add nodes so repeated palette clicks don't stack at one point.
  const addCascade = useRef(0);

  // Role Editor state: null = closed; { initial?: Role } = open (new or fork).
  const [editorState, setEditorState] = useState<{ initial?: Role } | null>(null);

  const validation = useMemo(() => validateGraph(nodes, edges), [nodes, edges]);
  const turns = useCrewTurns(nodes, edges, validation.ok);
  const issues = useMemo(() => withTurns(validation.byNode, turns), [validation.byNode, turns]);

  // Latest graph refs so history callbacks never capture stale state.
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;

  const historyRef = useRef(createHistory());
  const [, bumpHistory] = useReducer((c: number) => c + 1, 0);

  const pushHistory = useCallback((key: string | null = null) => {
    historyRef.current = pushSnapshot(
      historyRef.current,
      { nodes: nodesRef.current, edges: edgesRef.current },
      key,
    );
    bumpHistory();
  }, []);

  const applySnapshot = useCallback(
    (snap: GraphSnapshot) => {
      // Snapshots capture xyflow's internal `selected` flag along with the
      // node/edge data. Restoring it verbatim can silently re-select a node
      // that isn't reflected in `selectedId` (the brass ring keys off
      // `selectedId`, not `selected`) — a later Backspace would then delete
      // an invisibly-selected node. Strip the flag on restore.
      setNodes(snap.nodes.map((n) => ({ ...n, selected: false })));
      setEdges(snap.edges.map((e) => ({ ...e, selected: false })));
      setSelectedId((id) => (id && snap.nodes.some((n) => n.id === id) ? id : null));
    },
    [setNodes, setEdges],
  );

  const applyUndo = useCallback(() => {
    const r = undoHistory(historyRef.current, { nodes: nodesRef.current, edges: edgesRef.current });
    if (!r) return;
    historyRef.current = r.stack;
    applySnapshot(r.restored);
    bumpHistory();
  }, [applySnapshot]);

  const applyRedo = useCallback(() => {
    const r = redoHistory(historyRef.current, { nodes: nodesRef.current, edges: edgesRef.current });
    if (!r) return;
    historyRef.current = r.stack;
    applySnapshot(r.restored);
    bumpHistory();
  }, [applySnapshot]);

  const runTidy = useCallback(() => {
    if (tidyTimer.current !== null) window.clearTimeout(tidyTimer.current);
    pushHistory();
    setTidying(true);
    setNodes((ns) => tidyLayout(ns, edgesRef.current));
    // Let the position transition play, then settle the viewport on the result.
    tidyTimer.current = window.setTimeout(() => {
      tidyTimer.current = null;
      setTidying(false);
      void rf.fitView({ padding: FIT_PADDING, maxZoom: 1, duration: 280 });
    }, 300);
  }, [pushHistory, setNodes, rf]);

  const patchData = useCallback(
    (id: string, partial: Partial<StageNodeData>) => {
      pushHistory(`patch:${id}:${Object.keys(partial).sort().join("+")}`);
      setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...partial } } : n)));
      // Changing a stage out of a review archetype strips its now-invalid loop.
      if (partial.role !== undefined && !isReviewArchetype(partial.role)) {
        setEdges((es) => es.filter((e) => !(e.data?.kind === "loop" && e.source === id)));
      }
    },
    [setNodes, setEdges, pushHistory],
  );

  // The author's word on the stages a line names (#1944), as one change.
  const runSideBySide = useCallback(
    (ids: string[]) => {
      const off = (n: StageNodeT) => ids.includes(n.id) && !n.data.parallelSafe && !archetypeFor(n.data.role).ships;
      if (!nodesRef.current.some(off)) return;
      pushHistory();
      setNodes((ns) => ns.map((n) => (off(n) ? { ...n, data: { ...n.data, parallelSafe: true } } : n)));
    },
    [setNodes, pushHistory],
  );

  const addNode = useCallback(
    (role: string, position?: { x: number; y: number }) => {
      pushHistory();
      const pos =
        position ??
        (() => {
          const rect = wrapperRef.current?.getBoundingClientRect();
          if (!rect) return { x: 0, y: 0 };
          const center = rf.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
          const k = addCascade.current++ % 6; // step each click-add off the center
          return { x: center.x + k * 30, y: center.y + k * 30 };
        })();
      const node: StageNodeT = { id: newId(), type: "stage", position: pos, data: newStageData(role) };
      setNodes((ns) => ns.concat(node));
      setSelectedId(node.id);
    },
    [rf, setNodes, pushHistory],
  );

  const onConnect = useCallback(
    (c: Connection) => {
      if (!c.source || !c.target || c.source === c.target) return;
      const flow = edges.filter((e) => (e.data?.kind ?? "flow") === "flow");
      // No duplicate edge, and never close a cycle (target already reaches source).
      const exists = flow.some((e) => e.source === c.source && e.target === c.target);
      if (exists) return;
      if (flowAncestors(c.source, flow).has(c.target)) return;
      const edge: StageEdge = {
        id: `f-${c.source}-${c.target}`,
        source: c.source,
        target: c.target,
        type: "flow",
        data: { kind: "flow" },
      };
      pushHistory();
      setEdges((es) => es.concat(edge));
    },
    [edges, setEdges, pushHistory],
  );

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      // A dropped crew file opens the import review (never edits this graph).
      if (openDroppedCrew(e)) return;
      const role = e.dataTransfer.getData(ARCHETYPE_DND_MIME);
      if (!role) return;
      addNode(role, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
    },
    [addNode, rf],
  );

  const removeNode = useCallback(
    (id: string) => {
      void rf.deleteElements({ nodes: [{ id }] });
    },
    [rf],
  );

  const onDisconnectEdge = useCallback(
    (edgeId: string) => {
      pushHistory();
      setEdges((es) => es.filter((e) => e.id !== edgeId));
    },
    [pushHistory, setEdges],
  );

  // Reconnect drag: drop on a handle re-routes (guarded), drop on the pane deletes.
  const reconnectOk = useRef(true);
  const onReconnectStart = useCallback(() => {
    reconnectOk.current = false;
  }, []);
  const onReconnect = useCallback(
    (oldEdge: StageEdge, conn: Connection) => {
      reconnectOk.current = true;
      if (!conn.source || !conn.target) return;
      if (oldEdge.source === conn.source && oldEdge.target === conn.target) return;
      if (!reconnectAllowed(oldEdge, { source: conn.source, target: conn.target }, edgesRef.current)) return;
      pushHistory();
      const prefix = oldEdge.data?.kind === "loop" ? "l" : "f";
      setEdges((es) =>
        es.map((e) =>
          e.id === oldEdge.id
            ? { ...e, id: `${prefix}-${conn.source}-${conn.target}`, source: conn.source!, target: conn.target! }
            : e,
        ),
      );
    },
    [pushHistory, setEdges],
  );
  const onReconnectEnd = useCallback(
    (_: MouseEvent | TouchEvent, edge: StageEdge) => {
      if (!reconnectOk.current) {
        pushHistory();
        setEdges((es) => es.filter((e) => e.id !== edge.id));
      }
      reconnectOk.current = true;
    },
    [pushHistory, setEdges],
  );

  // Guard the last node: a pipeline must keep at least one stage.
  const onBeforeDelete: OnBeforeDelete<StageNodeT, StageEdge> = useCallback(
    async ({ nodes: toDelete }) => {
      if (toDelete.length > 0 && nodes.length - toDelete.length < 1) return false;
      pushHistory();
      return true;
    },
    [nodes.length, pushHistory],
  );

  const onNodesDelete = useCallback(
    (deleted: Node[]) => {
      if (selectedId && deleted.some((n) => n.id === selectedId)) setSelectedId(null);
    },
    [selectedId],
  );

  const selectedNode = nodes.find((n) => n.id === selectedId) ?? null;

  // The dock keeps its content mounted through the close animation; the
  // rendered node lags selection by one width transition when closing.
  const [dockNode, setDockNode] = useState<StageNodeT | null>(null);
  useEffect(() => {
    if (selectedNode) setDockNode(selectedNode);
  }, [selectedNode]);
  const dockOpen = selectedNode !== null;
  // A narrow builder (a 960px window with the rail and the Companion open
  // leaves it about 350px) can't spare the dock's 320px beside the flow: the
  // inspector would leave the graph a sliver. There it docks under the flow,
  // full width, so the graph keeps its width and half the height (#1352
  // sweep). Measured on the builder's row; 0 (not laid out, jsdom) keeps it
  // beside.
  const rowRef = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const measure = () => {
      const w = row.clientWidth;
      if (w > 0) setStacked(w < STACK_DOCK_BELOW);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(row);
    return () => ro.disconnect();
  }, []);
  // With the inspector stacked open under it, the graph is half the height:
  // the minimap yields its corner to the zoom controls, as it does on a
  // narrow graph, and comes back when the inspector closes.
  const showMiniMap = miniMapShown && !(stacked && dockOpen);

  // The crew report card (#983) of the saved pipeline, read once per open.
  const savedId = pipeline?.pipeline.id ?? null;
  const [report, setReport] = useState<CrewReport | null>(null);
  useEffect(() => {
    if (!savedId) return;
    let alive = true;
    Promise.resolve()
      .then(() => ipc.getCrewReport(savedId))
      .then((r) => { if (alive) setReport(r ?? null); })
      .catch(() => { if (alive) setReport(null); });
    return () => { alive = false; };
  }, [savedId]);
  // Each node opened as the saved stage in its place (draftToGraph keeps
  // position order); a node added since has no record.
  const savedPosByNode = useMemo(() => {
    const sorted = [...(pipeline?.stages ?? [])].sort((a, b) => a.position - b.position);
    return new Map(initial.nodes.map((n, i) => [n.id, sorted[i]?.position]));
  }, [initial, pipeline]);
  const recordFor = (node: StageNodeT): StageRecord | null => {
    const pos = savedPosByNode.get(node.id);
    if (!report || pos === undefined) return null;
    // A stage given another role starts a new record.
    const outcome = report.stages.find((o) => o.position === pos && o.role === node.data.role) ?? null;
    const nameAt = (p: number | null) => {
      const n = nodes.find((x) => p !== null && savedPosByNode.get(x.id) === p);
      return n ? stageLabel(n.data) : "";
    };
    return {
      outcome,
      minRuns: report.minRuns,
      // A suggestion already applied in the draft has nothing left to offer.
      suggestions: outcome
        ? report.suggestions.filter((s) => s.position === pos && s.role === node.data.role && s.model !== node.data.agentModel)
        : [],
      name: stageLabel(node.data),
      senderName: nameAt,
    };
  };

  // The selected review stage's loop, derived from its loop edge.
  const loopEdgeForSelected = selectedId
    ? edges.find((e) => e.data?.kind === "loop" && e.source === selectedId)
    : undefined;
  const loopState: LoopState = {
    target: loopEdgeForSelected?.target ?? null,
    max: loopEdgeForSelected?.data?.loopMax ?? 2,
    mode: loopEdgeForSelected?.data?.loopMode ?? "gated",
  };

  // Valid loop targets for the inspector: the selected node's flow-ancestors.
  const loopTargets = useMemo(() => {
    if (!selectedNode) return [];
    const flow = edges.filter((e) => (e.data?.kind ?? "flow") === "flow");
    const ancestors = flowAncestors(selectedNode.id, flow);
    return nodes
      .filter((n) => ancestors.has(n.id))
      .map((n) => ({ value: n.id, label: stageLabel(n.data) }));
  }, [selectedNode, nodes, edges]);

  const setLoop = useCallback(
    (next: LoopState) => {
      if (!selectedId) return;
      pushHistory(`loop:${selectedId}`);
      setEdges((es) => {
        const withoutLoop = es.filter((e) => !(e.data?.kind === "loop" && e.source === selectedId));
        if (!next.target) return withoutLoop;
        return withoutLoop.concat(loopEdge(selectedId, next.target, next.max, next.mode));
      });
    },
    [selectedId, setEdges, pushHistory],
  );

  // Escape closes the dock — but not while the Role Editor modal is up;
  // ModalShell owns Escape there. Also handles ⌘Z/⇧⌘Z, suppressed while typing.
  const editorOpenRef = useRef(false);
  editorOpenRef.current = editorState !== null;
  useEffect(() => {
    const isEditable = (t: EventTarget | null) =>
      t instanceof HTMLElement &&
      (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !editorOpenRef.current) {
        setSelectedId(null);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !isEditable(e.target)) {
        e.preventDefault();
        if (e.shiftKey) applyRedo();
        else applyUndo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [applyUndo, applyRedo]);

  const firstBlocking = validation.blocking[0]?.message ?? null;
  const warnCount = validation.warnings.length;

  const HINT_KEY = "octo.builder.hint.connect";
  const [hintDismissed, setHintDismissed] = useState(() => localStorage.getItem(HINT_KEY) === "1");
  const hasFlowEdges = edges.some((e) => (e.data?.kind ?? "flow") === "flow");
  const hintVisible = !hintDismissed && nodes.length >= 2 && !hasFlowEdges;

  const unnamed = name.trim().length === 0;
  const canSave = !saving && !unnamed && validation.ok;

  const onSave = async () => {
    // The button's own guard isn't the only one: a save can't start while
    // one runs, without a name, or while a blocker stands.
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const stages = graphToStageDrafts(nodes, edges);
      await save({
        pipelineId: pipeline?.pipeline.id ?? null, // the backend forks builtins
        name: name.trim(),
        description: description.trim(),
        stages,
      });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };

  const onDelete = async () => {
    if (!pipeline) return;
    try {
      await remove(pipeline.pipeline.id);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col octo-fade-in">
      {/* The builder's head (Atelier, refined, #1352 PR 8): a label, the
          crew's name as the surface's one serif headline, its description
          as a sans sentence. */}
      <div className="px-6 pb-3 pt-5">
        <p className="octo-label m-0 mb-1.5">Crew builder</p>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Name this pipeline"
          aria-label="Pipeline name"
          className="mb-1 w-full border-b border-transparent bg-transparent pb-1 font-serif text-[24px] leading-tight tracking-[-0.01em] text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] placeholder:text-octo-mute hover:border-octo-hairline-soft focus:border-octo-brass"
        />
        <input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="When should the team reach for it?"
          aria-label="Pipeline description"
          className="w-full border-b border-transparent bg-transparent pb-1 text-[13px] text-octo-sage outline-none transition-colors duration-[var(--dur-quick)] placeholder:text-octo-mute hover:border-octo-hairline-soft focus:border-octo-brass"
        />
      </div>

      <div ref={rowRef} data-stacked={stacked || undefined} className={`flex min-h-0 flex-1 ${stacked ? "flex-col" : ""}`}>
        <div ref={wrapperRef} className={`octo-flow relative min-h-0 flex-1 ${tidying ? "octo-flow--tidying" : ""}`} onDrop={onDrop} onDragOver={(e) => e.preventDefault()}>
          {/* The provider must wrap ReactFlow so the custom node components it
              renders can read validation / selection / the remove handler. */}
          <BuilderProvider
            value={{
              validation: issues,
              selectedId,
              onRemove: removeNode,
              canRemove: nodes.length > 1,
              onDisconnect: onDisconnectEdge,
            }}
          >
            <ReactFlow<StageNodeT, StageEdge>
              nodes={nodes}
              edges={edges}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              onReconnect={onReconnect}
              onReconnectStart={onReconnectStart}
              onReconnectEnd={onReconnectEnd}
              onBeforeDelete={onBeforeDelete}
              onNodesDelete={onNodesDelete}
              onNodeClick={(_, n) => setSelectedId(n.id)}
              onPaneClick={() => setSelectedId(null)}
              onNodeDragStart={() => pushHistory()}
              nodeDragThreshold={NODE_DRAG_THRESHOLD}
              forceColorMode={colorMode}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              defaultEdgeOptions={defaultEdgeOptions}
              deleteKeyCode={["Backspace", "Delete"]}
              minZoom={0.4}
              maxZoom={1.75}
              fitView
              fitViewOptions={{ padding: FIT_PADDING, maxZoom: 1 }}
              proOptions={{ hideAttribution: true }}
              className="bg-transparent"
            >
              <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="var(--brass-faint)" />
              <Controls
                showInteractive={false}
                position="bottom-right"
                className={`octo-flow-controls !mr-4 transition-[margin] duration-[280ms] ${
                  showMiniMap ? "!mb-[178px]" : "!mb-4"
                }`}
              />
              <MiniMap
                pannable
                zoomable
                position="bottom-right"
                className={`octo-flow-minimap !m-4 transition-opacity duration-[220ms] ${
                  showMiniMap ? "" : "pointer-events-none opacity-0"
                }`}
              />
              <Panel position="top-left">
                <NodePalette
                  open={paletteOpen}
                  onToggle={() => setPaletteOpen((v) => !v)}
                  onAdd={addNode}
                  onNewRole={() => setEditorState({})}
                  onEditRole={(role) => setEditorState({ initial: role })}
                />
              </Panel>
              <Panel position="top-right" className="!m-3">
                <div className="octo-fade-in flex items-center rounded-tray border border-octo-hairline-soft bg-octo-panel p-0.5 shadow-[var(--lift-soft)]">
                  <button
                    type="button"
                    aria-label="Undo (⌘Z)"
                    title="Undo (⌘Z)"
                    disabled={!canUndo(historyRef.current)}
                    onClick={applyUndo}
                    className={iconButtonClass(!canUndo(historyRef.current))}
                  >
                    <Undo2 size={15} strokeWidth={1.75} aria-hidden />
                  </button>
                  <button
                    type="button"
                    aria-label="Redo (⇧⌘Z)"
                    title="Redo (⇧⌘Z)"
                    disabled={!canRedo(historyRef.current)}
                    onClick={applyRedo}
                    className={iconButtonClass(!canRedo(historyRef.current))}
                  >
                    <Redo2 size={15} strokeWidth={1.75} aria-hidden />
                  </button>
                  <button
                    type="button"
                    aria-label="Tidy layout"
                    title="Tidy layout — arrange stages on a clean grid"
                    onClick={runTidy}
                    className={iconButtonClass(false)}
                  >
                    <Network size={15} strokeWidth={1.75} aria-hidden />
                  </button>
                  {pipeline && (
                    <>
                      <span aria-hidden className="mx-0.5 h-4 w-px bg-octo-hairline-soft" />
                      <button
                        type="button"
                        data-tour="builder-export-crew"
                        aria-label="Export crew…"
                        title="Export crew… — save the saved pipeline and its custom roles as a .octocrew.json file"
                        onClick={() => void exportCrewFile(pipeline.pipeline.id)}
                        className={iconButtonClass(false)}
                      >
                        <Download size={15} strokeWidth={1.75} aria-hidden />
                      </button>
                      <button
                        type="button"
                        aria-label="Copy crew as JSON"
                        title="Copy crew as JSON — the saved pipeline and its custom roles"
                        onClick={() => void copyCrewJson(pipeline.pipeline.id)}
                        className={iconButtonClass(false)}
                      >
                        <Copy size={15} strokeWidth={1.75} aria-hidden />
                      </button>
                    </>
                  )}
                </div>
              </Panel>
              <Panel position="bottom-center" className="!mb-4">
                <div
                  data-testid="connect-hint"
                  aria-hidden={!hintVisible}
                  inert={!hintVisible}
                  className={`flex items-center gap-2 rounded-tray border border-octo-hairline-soft bg-octo-panel py-1 pl-3 pr-1 text-[12px] text-octo-sage shadow-[var(--lift-soft)] transition-opacity duration-[var(--dur-quick)] ${
                    hintVisible ? "" : "pointer-events-none opacity-0"
                  }`}
                >
                  Drag from a stage's edge to connect it
                  <button
                    type="button"
                    aria-label="Dismiss hint"
                    title="Dismiss"
                    onClick={() => {
                      localStorage.setItem(HINT_KEY, "1");
                      setHintDismissed(true);
                    }}
                    className="flex h-6 w-6 items-center justify-center rounded-control text-octo-mute transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass"
                  >
                    <X size={12} aria-hidden />
                  </button>
                </div>
              </Panel>
            </ReactFlow>
          </BuilderProvider>
        </div>

        {/* Stage dock — outside the flow's overflow, so it can never clip. */}
        <div
          data-testid="stage-dock"
          data-open={dockOpen}
          aria-hidden={!dockOpen}
          onTransitionEnd={(e) => {
            // `transitionend` bubbles from child transitions (e.g. the 150ms
            // hover-color transition on the inspector's close button), which
            // can unmount the dock's content mid-close. Only react to the
            // dock's own width transition.
            if (e.target === e.currentTarget && e.propertyName === (stacked ? "height" : "width") && !dockOpen) {
              setDockNode(null);
            }
          }}
          className={`shrink-0 overflow-hidden bg-octo-bg duration-[280ms] ease-[var(--ease-octo)] ${
            stacked
              ? `border-t transition-[height,border-color] ${dockOpen ? "h-[48%] border-octo-hairline-soft" : "h-0 border-transparent"}`
              : `border-l transition-[width,border-color] ${dockOpen ? "w-[320px] border-octo-hairline-soft" : "w-0 border-transparent"}`
          }`}
        >
          {dockNode && (
            <div className={stacked ? "h-full w-full" : "h-full w-[320px]"} inert={!dockOpen}>
              <StageInspector
                key={dockNode.id}
                node={dockNode}
                ancestors={loopTargets}
                loop={loopState}
                issue={issues[dockNode.id]}
                record={recordFor(dockNode)}
                onPatch={(p) => patchData(dockNode.id, p)}
                onSetLoop={setLoop}
                onClose={() => setSelectedId(null)}
              />
            </div>
          )}
        </div>
      </div>

      <CrewTurnsLine turns={turns} onSideBySide={runSideBySide} />

      {/* The builder's action bar: the validation read-out at the left,
          then Delete, Cancel and the one primary at the right edge. */}
      <div className="flex items-center gap-1.5 border-t border-octo-hairline-soft px-6 py-2.5">
        {/* Live validation read-out: the first blocker, else the first caution
            (stated, not just counted; an unnamed crew's reason before it),
            else the stage count and either "ready" or, for an unnamed crew,
            why Save waits (the reason beside the disabled button, spec §3.8;
            never "ready" while Save can't run). */}
        <div className="min-w-0 flex-1 truncate text-[12.5px]">
          {error ? (
            <span className="text-octo-rouge">{error}</span>
          ) : firstBlocking ? (
            <span className="text-octo-rouge" title={firstBlocking}>
              {firstBlocking}
            </span>
          ) : warnCount > 0 ? (
            // An unnamed crew says why Save waits first, then the caution,
            // so the reason beside the disabled button is never hidden by it.
            <span
              title={[...(unnamed ? [NAME_TO_SAVE] : []), ...validation.warnings.map((w) => w.message)].join("\n")}
            >
              {unnamed && (
                <>
                  <span className="text-octo-sage" data-testid="builder-save-reason">
                    {NAME_TO_SAVE}
                  </span>
                  <span className="text-octo-mute"> · </span>
                </>
              )}
              <span className="text-octo-warning">
                {validation.warnings[0].message}
                {warnCount > 1 ? ` (+${warnCount - 1} more)` : ""}
              </span>
            </span>
          ) : (
            <span>
              <span className="font-mono text-[11px] text-octo-mute">
                {nodes.length === 1 ? "1 stage" : `${nodes.length} stages`} ·{unnamed ? " " : " ready"}
              </span>
              {unnamed && (
                <span className="text-octo-sage" data-testid="builder-save-reason">
                  {NAME_TO_SAVE}
                </span>
              )}
            </span>
          )}
        </div>

        {/* Role editor — mounts as a ModalShell portal above the builder */}
        {editorState !== null && (
          <RoleEditor
            initial={editorState.initial}
            onSaved={() => {
              // Refresh role store so palette reflects the new role immediately.
              void useRolesStore.getState().load();
              setEditorState(null);
            }}
            onClose={() => setEditorState(null)}
          />
        )}

        {pipeline && !isBuiltin &&
          (confirmingDelete ? (
            <button type="button" onClick={() => void onDelete()} className={toneButtonClass("rouge")}>
              Confirm delete?
            </button>
          ) : (
            <button type="button" onClick={() => setConfirmingDelete(true)} className={QUIET_DANGER}>
              Delete
            </button>
          ))}
        <Button variant="quiet" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="ink"
          disabledReason={
            canSave
              ? null
              : saving
                ? "Saving the pipeline"
                : unnamed
                  ? NAME_TO_SAVE
                  : (firstBlocking ?? "Fix the flagged stage to save")
          }
          onClick={() => void onSave()}
        >
          {isBuiltin ? "Save as my copy" : "Save pipeline"}
        </Button>
      </div>
    </div>
  );
}
