import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  CircularProgress,
  FormControl,
  IconButton,
  InputLabel,
  LinearProgress,
  MenuItem,
  Paper,
  Select,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from "@mui/material";
import { alpha, useTheme } from "@mui/material/styles";
import {
  AccountTreeOutlined as GraphIcon,
  Close as CloseIcon,
  FilterAltOff as ResetIcon,
  HubOutlined as FocusIcon,
  OpenInNew as OpenInNewIcon,
  Refresh as RefreshIcon,
  Sync as SyncIcon,
} from "@mui/icons-material";
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import dagre from "dagre";
import {
  getKnowledgeGraph,
  type GraphNode,
  type KnowledgeEntityType,
  type KnowledgeGraph,
} from "../../api/knowledgeApi";
import { getEntitySnapshot } from "../../api/entitiesApi";
import { formatDay } from "../../utils/format";
import { HighlightedText } from "./HighlightedText";
import { SourceEvidenceDialog, type EvidenceTarget } from "./SourceEvidenceDialog";
import { WikiInfoButton } from "./WikiInfoPopover";
import {
  KNOWLEDGE_ENTITY_COLORS,
  KNOWLEDGE_ENTITY_TYPES,
  KNOWLEDGE_ENTITY_TYPE_LABELS,
  KNOWLEDGE_ENTITY_TYPE_PLURALS,
  entityWikiPathFor,
  fallbackEntityLabelFromPath,
  getKnowledgeApiErrorMessage,
  normalizeWhitespace,
} from "./knowledgeShared";

const NODE_WIDTH = 212;
const NODE_HEIGHT = 64;

interface WikiGraphPanelProps {
  /** Aktuell ausgewählte Entitätsseite beim Wechsel in den Graph-Tab. */
  initialFocusPath: string | null;
  onOpenWikiPage: (path: string) => void;
  onSyncKnowledge?: () => void;
  syncing?: boolean;
  /** Ob der Graph-Tab gerade sichtbar ist (für `fitView` nach dem Wieder-Einblenden). */
  active?: boolean;
  /**
   * Einmaliger Refresh-Anstoß (z. B. nach Kompilierung oder fremder Aktivität).
   * Kein Polling: der Graph lädt nur bei Filter-/Fokusänderung oder diesem Signal.
   */
  refreshSignal?: number;
}

type EntityNodeData = {
  label: string;
  type: KnowledgeEntityType;
  evidenceCount: number;
  isFocus: boolean;
  wikiPath: string;
};

interface FocusOption {
  wikiPath: string;
  label: string;
  type: KnowledgeEntityType | null;
  evidenceCount?: number;
}

interface FlowEdgeColors {
  edge: string;
  edgeSelected: string;
}

/* -------------------------------------------------------------------------- */
/* Knoten und Kanten                                                           */
/* -------------------------------------------------------------------------- */

const handleStyle = {
  opacity: 0,
  width: 1,
  height: 1,
  minWidth: 1,
  minHeight: 1,
  border: 0,
  background: "transparent",
  pointerEvents: "none" as const,
};

function EntityGraphNode({ data }: { data: EntityNodeData }) {
  const theme = useTheme();
  const color = KNOWLEDGE_ENTITY_COLORS[data.type];
  const isDark = theme.palette.mode === "dark";
  return (
    <Box
      title={`${data.label} · ${KNOWLEDGE_ENTITY_TYPE_LABELS[data.type]} · ${data.evidenceCount} ${data.evidenceCount === 1 ? "Beleg" : "Belege"} · Klick öffnet die Wiki-Seite`}
      sx={{
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        boxSizing: "border-box",
        px: 1.25,
        py: 0.75,
        borderRadius: 2,
        border: "1.5px solid",
        borderColor: data.isFocus ? color : alpha(color, 0.65),
        bgcolor: isDark ? alpha(color, 0.24) : alpha(color, 0.1),
        boxShadow: data.isFocus
          ? `0 0 0 3px ${alpha(color, 0.28)}`
          : "0 1px 3px rgba(0,0,0,0.14)",
        display: "flex",
        alignItems: "center",
        gap: 1,
        cursor: "pointer",
        transition: "box-shadow 120ms ease, transform 120ms ease",
        "&:hover": {
          boxShadow: `0 0 0 3px ${alpha(color, 0.34)}`,
          transform: "translateY(-1px)",
        },
      }}
    >
      <Handle
        type="target"
        position={Position.Left}
        isConnectable={false}
        style={handleStyle}
      />
      <Box
        sx={{
          width: 8,
          alignSelf: "stretch",
          borderRadius: 1,
          bgcolor: color,
          flexShrink: 0,
        }}
      />
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography
          variant="body2"
          component="div"
          noWrap
          sx={{ fontWeight: 700, lineHeight: 1.3 }}
        >
          {data.label}
        </Typography>
        <Typography
          variant="caption"
          component="div"
          color="text.secondary"
          noWrap
          sx={{ lineHeight: 1.35 }}
        >
          {KNOWLEDGE_ENTITY_TYPE_LABELS[data.type]} · {data.evidenceCount}{" "}
          {data.evidenceCount === 1 ? "Beleg" : "Belege"}
          {data.isFocus ? " · Fokus" : ""}
        </Typography>
      </Box>
      <Handle
        type="source"
        position={Position.Right}
        isConnectable={false}
        style={handleStyle}
      />
    </Box>
  );
}

const nodeTypes = { knowledgeEntity: EntityGraphNode };

function edgeStrokeWidth(weight: number): number {
  const safeWeight = Number.isFinite(weight) ? Math.max(1, weight) : 1;
  return 1.5 + Math.min(safeWeight - 1, 5) * 0.8;
}

function buildFlowGraph(
  graph: KnowledgeGraph,
  selectedEdgeId: string | null,
  colors: FlowEdgeColors
): { nodes: Node<EntityNodeData>[]; edges: Edge[]; edgeCount: number } {
  const validNodeIds = new Set(graph.nodes.map((node) => node.id));
  const validEdges = graph.edges.filter(
    (edge) => validNodeIds.has(edge.source) && validNodeIds.has(edge.target)
  );

  const layout = new dagre.graphlib.Graph();
  layout.setDefaultEdgeLabel(() => ({}));
  layout.setGraph({ rankdir: "LR", nodesep: 42, ranksep: 96, marginx: 24, marginy: 24 });
  for (const node of graph.nodes) {
    layout.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }
  for (const edge of validEdges) {
    layout.setEdge(edge.source, edge.target);
  }
  dagre.layout(layout);

  const nodes: Node<EntityNodeData>[] = graph.nodes.map((node) => {
    const position = layout.node(node.id) as { x: number; y: number } | undefined;
    return {
      id: node.id,
      type: "knowledgeEntity",
      position: {
        x: (position?.x ?? 0) - NODE_WIDTH / 2,
        y: (position?.y ?? 0) - NODE_HEIGHT / 2,
      },
      data: {
        label: node.label,
        type: node.type,
        evidenceCount: node.evidenceCount,
        isFocus: node.id === graph.focusNodeId,
        wikiPath: node.wikiPath,
      },
    };
  });

  const hasSelection =
    Boolean(selectedEdgeId) && validEdges.some((edge) => edge.id === selectedEdgeId);

  const edges: Edge[] = validEdges.map((edge) => {
    const selected = edge.id === selectedEdgeId;
    const dimmed = hasSelection && !selected;
    const width = edgeStrokeWidth(edge.weight);
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: "default",
      // Keine Pfeilspitzen, kein Label: Verbindungen sind ungerichtet und ungelabelt.
      style: {
        stroke: selected ? colors.edgeSelected : colors.edge,
        strokeWidth: selected ? width + 1.25 : width,
        opacity: dimmed ? 0.25 : 0.9,
      },
      interactionWidth: 24,
      selectable: true,
    };
  });

  return { nodes, edges, edgeCount: validEdges.length };
}

/* -------------------------------------------------------------------------- */
/* React-Flow-Canvas                                                           */
/* -------------------------------------------------------------------------- */

interface GraphCanvasProps {
  nodes: Node<EntityNodeData>[];
  edges: Edge[];
  fitKey: string;
  onNodeClick: (event: ReactMouseEvent, node: Node) => void;
  onEdgeClick: (event: ReactMouseEvent, edge: Edge) => void;
  onPaneClick: () => void;
}

function GraphCanvas({
  nodes,
  edges,
  fitKey,
  onNodeClick,
  onEdgeClick,
  onPaneClick,
}: GraphCanvasProps) {
  const theme = useTheme();
  const { fitView } = useReactFlow();

  useEffect(() => {
    if (nodes.length === 0) return;
    const timer = window.setTimeout(() => {
      void fitView({ padding: 0.22, duration: 250 });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [fitKey, fitView, nodes.length]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      fitView
      fitViewOptions={{ padding: 0.22 }}
      minZoom={0.2}
      maxZoom={1.75}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable
      zoomOnScroll={false}
      zoomOnDoubleClick
      panOnScroll={false}
      onNodeClick={onNodeClick}
      onEdgeClick={onEdgeClick}
      onPaneClick={onPaneClick}
      colorMode={theme.palette.mode === "dark" ? "dark" : "light"}
    >
      <Background gap={18} size={1} />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}

/* -------------------------------------------------------------------------- */
/* Panel                                                                       */
/* -------------------------------------------------------------------------- */

function buildSourceEvidenceTarget(
  sourceKey: string,
  sourceTitle: string,
  sourceDate: string | null,
  quote: string,
  anchor: EvidenceTarget["anchor"],
  noteId: string | null | undefined
): EvidenceTarget {
  return {
    sourceKey,
    sourceTitle,
    sourceDate,
    quote,
    anchor: anchor ?? null,
    noteId: noteId ?? null,
  };
}

/**
 * Dritter Wiki-Tab: belegter Entitäten-Graph. Knoten sind Entitäten, Kanten
 * entstehen ausschließlich aus gemeinsamem Vorkommen in derselben destillierten
 * Aussage (ungerichtet, ungelabelt). Fokus, Tiefe, Typ-, Quellen- und
 * Zeitraumfilter sowie eine Evidenz-Seitenleiste mit Beleg-Dialog.
 */
export function WikiGraphPanel({
  initialFocusPath,
  onOpenWikiPage,
  onSyncKnowledge,
  syncing = false,
  active = true,
  refreshSignal,
}: WikiGraphPanelProps) {
  const theme = useTheme();

  const [focusPath, setFocusPath] = useState<string | null>(initialFocusPath);
  const [depth, setDepth] = useState<1 | 2>(1);
  const [types, setTypes] = useState<KnowledgeEntityType[]>([...KNOWLEDGE_ENTITY_TYPES]);
  const [source, setSource] = useState<string | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const [graph, setGraph] = useState<KnowledgeGraph | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [graphRevision, setGraphRevision] = useState(0);
  const [sourceIndex, setSourceIndex] = useState<
    Record<string, { title: string; date: string | null }>
  >({});
  const [entityOptions, setEntityOptions] = useState<FocusOption[]>([]);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [evidenceTarget, setEvidenceTarget] = useState<EvidenceTarget | null>(null);

  const mountedRef = useRef(true);
  const requestRef = useRef(0);
  const userChangedFocusRef = useRef(false);
  const initialFocusRef = useRef(initialFocusPath);

  const selectedTypes = useMemo(
    () => KNOWLEDGE_ENTITY_TYPES.filter((type) => types.includes(type)),
    [types]
  );
  const dateError =
    from && to && from > to ? "Der Zeitraum ist ungültig: „Von“ muss vor „Bis“ liegen." : null;

  /* --------------------------- Entitäten für Fokus -------------------------- */

  useEffect(() => {
    let cancelled = false;
    getEntitySnapshot()
      .then((snapshot) => {
        if (cancelled) return;
        setEntityOptions(
          snapshot.entities.map((entity) => ({
            wikiPath: entityWikiPathFor(entity.type, entity.slug),
            label: entity.name,
            type: entity.type,
          }))
        );
      })
      .catch(() => {
        // Fokus-Auswahl nutzt dann nur die Knoten des aktuellen Graphen.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    // Fokus erst übernehmen, wenn der Graph sichtbar ist – so wird beim
    // Seitenwechsel im Seiten-Tab kein versteckter Graph-Abruf ausgelöst.
    if (!active) return;
    if (
      initialFocusPath &&
      initialFocusPath !== initialFocusRef.current &&
      !userChangedFocusRef.current
    ) {
      initialFocusRef.current = initialFocusPath;
      setFocusPath(initialFocusPath);
      setSelectedEdgeId(null);
    }
  }, [active, initialFocusPath]);

  /* ----------------------------- Graph laden ------------------------------ */

  const fetchGraph = useCallback(async () => {
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = await getKnowledgeGraph({
        ...(focusPath ? { focusPath } : {}),
        depth,
        ...(selectedTypes.length > 0 ? { types: selectedTypes } : {}),
        ...(source ? { source } : {}),
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
      });
      if (!mountedRef.current || requestId !== requestRef.current) return;
      setGraph(result);
      setGraphRevision((value) => value + 1);
      setSourceIndex((previous) => {
        let changed = false;
        const next = { ...previous };
        for (const edge of result.edges) {
          for (const evidence of edge.evidence) {
            const existing = next[evidence.sourceKey];
            if (
              !existing ||
              existing.title !== evidence.sourceTitle ||
              existing.date !== evidence.sourceDate
            ) {
              next[evidence.sourceKey] = {
                title: evidence.sourceTitle,
                date: evidence.sourceDate,
              };
              changed = true;
            }
          }
        }
        return changed ? next : previous;
      });
    } catch (err) {
      if (!mountedRef.current || requestId !== requestRef.current) return;
      setGraph(null);
      setError(
        getKnowledgeApiErrorMessage(err, "Der Wissensgraph konnte nicht geladen werden.")
      );
    } finally {
      if (mountedRef.current && requestId === requestRef.current) {
        setLoading(false);
      }
    }
  }, [depth, focusPath, from, selectedTypes, source, to]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (dateError) {
      requestRef.current += 1;
      setLoading(false);
      return;
    }
    void fetchGraph();
  }, [dateError, fetchGraph]);

  // Einmaliger Refresh-Anstoß (kein Polling): z. B. nachdem eine Kompilierung
  // oder eine Aktivität eines anderen Geräts abgeschlossen wurde.
  const lastRefreshSignalRef = useRef(refreshSignal);
  useEffect(() => {
    if (refreshSignal === undefined || refreshSignal === lastRefreshSignalRef.current) return;
    if (!active) return;
    lastRefreshSignalRef.current = refreshSignal;
    if (dateError) return;
    void fetchGraph();
  }, [active, dateError, fetchGraph, refreshSignal]);

  /* ------------------------------- Ableitungen ---------------------------- */

  const focusOptions = useMemo(() => {
    const map = new Map<string, FocusOption>();
    for (const node of graph?.nodes ?? []) {
      map.set(node.wikiPath, {
        wikiPath: node.wikiPath,
        label: node.label,
        type: node.type,
        evidenceCount: node.evidenceCount,
      });
    }
    for (const option of entityOptions) {
      if (!map.has(option.wikiPath)) map.set(option.wikiPath, option);
    }
    if (focusPath && !map.has(focusPath)) {
      map.set(focusPath, {
        wikiPath: focusPath,
        label: fallbackEntityLabelFromPath(focusPath),
        type: null,
      });
    }
    const typeOrder = (type: KnowledgeEntityType | null) =>
      type ? KNOWLEDGE_ENTITY_TYPES.indexOf(type) : KNOWLEDGE_ENTITY_TYPES.length;
    return [...map.values()].sort(
      (a, b) =>
        typeOrder(a.type) - typeOrder(b.type) || a.label.localeCompare(b.label, "de")
    );
  }, [entityOptions, focusPath, graph]);

  const selectedFocusOption = useMemo(() => {
    if (!focusPath) return null;
    return (
      focusOptions.find((option) => option.wikiPath === focusPath) ?? {
        wikiPath: focusPath,
        label: fallbackEntityLabelFromPath(focusPath),
        type: null,
      }
    );
  }, [focusOptions, focusPath]);

  const sourceOptions = useMemo(() => {
    const list = Object.entries(sourceIndex).map(([key, value]) => ({
      key,
      title: value.title || key,
      date: value.date,
    }));
    if (source && !list.some((item) => item.key === source)) {
      list.push({ key: source, title: source, date: null });
    }
    return list.sort(
      (a, b) => a.title.localeCompare(b.title, "de") || a.key.localeCompare(b.key)
    );
  }, [source, sourceIndex]);

  const nodeById = useMemo(
    () => new Map<string, GraphNode>((graph?.nodes ?? []).map((node) => [node.id, node])),
    [graph]
  );

  const selectedEdge = useMemo(
    () => graph?.edges.find((edge) => edge.id === selectedEdgeId) ?? null,
    [graph, selectedEdgeId]
  );

  const flow = useMemo(() => {
    if (!graph) return { nodes: [] as Node<EntityNodeData>[], edges: [] as Edge[], edgeCount: 0 };
    return buildFlowGraph(graph, selectedEdgeId, {
      edge: alpha(
        theme.palette.text.primary,
        theme.palette.mode === "dark" ? 0.42 : 0.32
      ),
      edgeSelected: theme.palette.primary.main,
    });
  }, [graph, selectedEdgeId, theme]);

  const hasActiveFilters =
    selectedTypes.length !== KNOWLEDGE_ENTITY_TYPES.length ||
    source !== null ||
    from !== "" ||
    to !== "";
  const focusLabel = selectedFocusOption?.label ?? null;

  /* ------------------------------- Aktionen ------------------------------- */

  const handleFocusChange = useCallback((_event: unknown, option: FocusOption | null) => {
    userChangedFocusRef.current = true;
    setFocusPath(option?.wikiPath ?? null);
    setSelectedEdgeId(null);
  }, []);

  const handleShowAll = useCallback(() => {
    userChangedFocusRef.current = true;
    setFocusPath(null);
    setSelectedEdgeId(null);
  }, []);

  const resetFilters = useCallback(() => {
    setTypes([...KNOWLEDGE_ENTITY_TYPES]);
    setSource(null);
    setFrom("");
    setTo("");
    setSelectedEdgeId(null);
  }, []);

  const toggleType = useCallback((type: KnowledgeEntityType) => {
    setSelectedEdgeId(null);
    setTypes((previous) => {
      if (previous.includes(type)) {
        if (previous.length === 1) return previous;
        return previous.filter((item) => item !== type);
      }
      return [...previous, type];
    });
  }, []);

  const handleNodeClick = useCallback(
    (_event: ReactMouseEvent, node: Node) => {
      const data = node.data as unknown as EntityNodeData;
      if (data?.wikiPath) onOpenWikiPage(data.wikiPath);
    },
    [onOpenWikiPage]
  );

  const handleEdgeClick = useCallback((_event: ReactMouseEvent, edge: Edge) => {
    setSelectedEdgeId(edge.id);
  }, []);

  const handlePaneClick = useCallback(() => {
    setSelectedEdgeId(null);
  }, []);

  const openEvidence = useCallback(
    (evidence: {
      sourceKey: string;
      sourceTitle: string;
      sourceDate: string | null;
      quote: string;
      anchor: EvidenceTarget["anchor"];
      noteId?: string | null;
    }) => {
      setEvidenceTarget(
        buildSourceEvidenceTarget(
          evidence.sourceKey,
          evidence.sourceTitle,
          evidence.sourceDate,
          evidence.quote,
          evidence.anchor,
          evidence.noteId
        )
      );
    },
    []
  );

  const focusNotFound =
    Boolean(focusPath) && graph !== null && graph.nodes.length === 0;
  const noConnections =
    graph !== null && graph.nodes.length > 0 && flow.edgeCount === 0;

  const renderEmptyState = () => {
    if (!graph) return null;
    const showReset = hasActiveFilters;
    const showShowAll = Boolean(focusPath);
    const showSync = Boolean(onSyncKnowledge);
    return (
      <Paper
        variant="outlined"
        sx={{
          p: { xs: 2.5, sm: 4 },
          textAlign: "center",
          borderRadius: 2,
          borderStyle: "dashed",
        }}
      >
        <GraphIcon sx={{ fontSize: 44, color: "text.disabled", mb: 1 }} />
        <Typography variant="h6" component="h3" sx={{ fontWeight: 700 }}>
          {focusNotFound
            ? "Fokus-Entität nicht im Graphen"
            : graph.nodes.length === 0
              ? "Keine Entitäten im Wissensgraphen"
              : "Keine Verbindungen im aktuellen Ausschnitt"}
        </Typography>
        <Typography
          variant="body2"
          color="text.secondary"
          sx={{ mt: 1, maxWidth: 620, mx: "auto", lineHeight: 1.65 }}
        >
          {focusNotFound
            ? `Für „${focusLabel ?? focusPath}“ sind im Wissensgraphen (mit den aktuellen Filtern) keine Entitäten enthalten. Es werden nur Entitäten mit Destillaten und aufgelösten Entitätsnennungen aufgenommen.`
              : graph.nodes.length === 0
                ? "Es liegen noch keine destillierten Aussagen mit erkannten Entitäten vor. Aktualisiere die Wissensbasis, damit Destillate entstehen, aus denen Knoten und belegte Verbindungen gebildet werden."
              : "Entitäten werden nur verbunden, wenn sie in derselben destillierten Aussage vorkommen. Für die aktuellen Filter gibt es keine solchen gemeinsamen Aussagen."}
        </Typography>
        {noConnections && graph.nodes.length > 0 && (
          <Stack
            direction="row"
            spacing={0.75}
            alignItems="center"
            justifyContent="center"
            flexWrap="wrap"
            useFlexGap
            sx={{ mt: 1.75 }}
          >
            <Typography variant="caption" color="text.secondary">
              Angezeigte Entitäten ohne Verbindung:
            </Typography>
            {graph.nodes.slice(0, 12).map((node) => (
              <Chip
                key={node.id}
                size="small"
                variant="outlined"
                label={node.label}
                sx={{
                  borderColor: KNOWLEDGE_ENTITY_COLORS[node.type],
                  height: 22,
                  fontSize: "0.72rem",
                }}
              />
            ))}
            {graph.nodes.length > 12 && (
              <Typography variant="caption" color="text.secondary">
                +{graph.nodes.length - 12} weitere
              </Typography>
            )}
          </Stack>
        )}
        {hasActiveFilters && (
          <Typography
            variant="caption"
            color="text.secondary"
            component="p"
            sx={{ mt: 1.5, maxWidth: 560, mx: "auto" }}
          >
            Aktive Filter (Entitätstyp, Quelle oder Zeitraum) können Entitäten und Verbindungen
            ausblenden.
          </Typography>
        )}
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          justifyContent="center"
          flexWrap="wrap"
          useFlexGap
          sx={{ mt: 2.25 }}
        >
          {showShowAll && (
            <Button variant="contained" startIcon={<GraphIcon />} onClick={handleShowAll}>
              Gesamtansicht
            </Button>
          )}
          {showReset && (
            <Button
              variant={showShowAll ? "outlined" : "contained"}
              startIcon={<ResetIcon />}
              onClick={resetFilters}
            >
              Filter zurücksetzen
            </Button>
          )}
          {showSync && (
            <Button
              variant="outlined"
              startIcon={<SyncIcon />}
              onClick={onSyncKnowledge}
              loading={syncing}
              disabled={syncing}
            >
              Wissensbasis aktualisieren
            </Button>
          )}
        </Stack>
      </Paper>
    );
  };

  const selectedEdgeSourceLabel = selectedEdge
    ? nodeById.get(selectedEdge.source)?.label ?? selectedEdge.source
    : "";
  const selectedEdgeTargetLabel = selectedEdge
    ? nodeById.get(selectedEdge.target)?.label ?? selectedEdge.target
    : "";

  return (
    <Box>
      <Box sx={{ mb: 1.5 }}>
        <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap>
          <Typography variant="h5" component="h2" sx={{ fontWeight: 700 }}>
            Wissensgraph
          </Typography>
          <WikiInfoButton label="Über den Wissensgraphen" paperWidth={460}>
            <Stack spacing={1.25}>
              <Typography variant="subtitle2" component="h3" fontWeight={700}>
                Über den Wissensgraphen
              </Typography>
              <Typography variant="body2" component="p" sx={{ m: 0, lineHeight: 1.65 }}>
                Der Graph zeigt, welche Entitäten in denselben destillierten Aussagen vorkommen.
                Verbindungen sind ungerichtet und ungelabelt – es gibt keine
                KI-Beziehungsextraktion, nur belegte gemeinsame Vorkommen. Klicke einen Knoten, um
                seine Wiki-Seite zu öffnen, oder eine Verbindung, um die Belege zu sehen.
              </Typography>
              <Typography variant="body2" component="p" sx={{ m: 0, lineHeight: 1.65 }}>
                Knotenfarbe = Entitätstyp. Die Linienstärke entspricht der Anzahl gemeinsamer
                Belege. Es gibt keine Pfeile, keine Kantentypen und keine geschätzten Kanten.
              </Typography>
              <Typography variant="body2" component="p" sx={{ m: 0, lineHeight: 1.65 }}>
                Filter: Entitätstypen, Fokus-Entität mit 1–2 Schritten Nachbarschaft, Quelle und
                Zeitraum. Mit „Gesamtansicht“ hebst du den Fokus auf.
              </Typography>
            </Stack>
          </WikiInfoButton>
        </Stack>
        <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.5 }}>
          Entitäten, die in denselben destillierten Aussagen vorkommen.
        </Typography>
      </Box>

      <Paper
        variant="outlined"
        component="section"
        aria-label="Graph-Filter"
        sx={{ p: { xs: 1.5, sm: 1.75 }, borderRadius: 2, mb: 2 }}
      >
        <Stack spacing={1.25}>
          <Stack
            direction={{ xs: "column", md: "row" }}
            spacing={1.25}
            alignItems={{ xs: "stretch", md: "center" }}
            flexWrap="wrap"
            useFlexGap
          >
            <Autocomplete<FocusOption>
              size="small"
              options={focusOptions}
              value={selectedFocusOption}
              onChange={handleFocusChange}
              getOptionLabel={(option) => option.label}
              isOptionEqualToValue={(option, value) => option.wikiPath === value.wikiPath}
              groupBy={(option) =>
                option.type ? KNOWLEDGE_ENTITY_TYPE_LABELS[option.type] : "Entität"
              }
              noOptionsText="Keine Entitäten gefunden"
              openOnFocus
              sx={{ minWidth: { xs: "100%", sm: 260 }, flex: { sm: "1 1 240px" }, maxWidth: { md: 340 } }}
              renderOption={(props, option) => (
                <li {...props} key={option.wikiPath}>
                  <Box sx={{ display: "flex", alignItems: "center", gap: 1, minWidth: 0, width: "100%" }}>
                    <Box
                      component="span"
                      sx={{
                        width: 10,
                        height: 10,
                        borderRadius: "50%",
                        flexShrink: 0,
                        bgcolor: option.type
                          ? KNOWLEDGE_ENTITY_COLORS[option.type]
                          : "text.disabled",
                      }}
                    />
                    <Box
                      component="span"
                      sx={{ minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                    >
                      {option.label}
                    </Box>
                    {option.evidenceCount != null && (
                      <Typography variant="caption" color="text.secondary" component="span">
                        {option.evidenceCount} Belege
                      </Typography>
                    )}
                  </Box>
                </li>
              )}
              renderInput={(params) => (
                <TextField
                  {...params}
                  label="Fokus-Entität suchen"
                  placeholder="Alle Entitäten (Gesamtansicht)"
                />
              )}
            />

            <Box
              title={
                !focusPath ? "Die Tiefe gilt nur mit einer Fokus-Entität." : "Nachbarschaftstiefe"
              }
            >
              <ToggleButtonGroup
                size="small"
                exclusive
                value={depth}
                onChange={(_event, value: 1 | 2 | null) => {
                  if (!value) return;
                  setDepth(value);
                  setSelectedEdgeId(null);
                }}
                disabled={!focusPath}
                aria-label="Nachbarschaftstiefe"
              >
                <ToggleButton value={1}>1 Schritt</ToggleButton>
                <ToggleButton value={2}>2 Schritte</ToggleButton>
              </ToggleButtonGroup>
            </Box>

            <FormControl
              size="small"
              sx={{ minWidth: 190, flex: { sm: "0 1 230px" } }}
              disabled={sourceOptions.length === 0 && !source}
            >
              <InputLabel id="wiki-graph-source-label">Quelle</InputLabel>
              <Select
                labelId="wiki-graph-source-label"
                id="wiki-graph-source-select"
                label="Quelle"
                value={source ?? ""}
                displayEmpty
                renderValue={(value) => {
                  const key = String(value ?? "");
                  if (!key) return "Alle Quellen";
                  const option = sourceOptions.find((item) => item.key === key);
                  return option
                    ? `${option.title}${option.date ? ` · ${formatDay(option.date)}` : ""}`
                    : key;
                }}
                onChange={(event) => {
                  setSource(event.target.value ? String(event.target.value) : null);
                  setSelectedEdgeId(null);
                }}
              >
                <MenuItem value="">Alle Quellen</MenuItem>
                {sourceOptions.map((option) => (
                  <MenuItem key={option.key} value={option.key}>
                    {option.title}
                    {option.date ? ` · ${formatDay(option.date)}` : ""}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>

            <TextField
              type="date"
              size="small"
              label="Von"
              value={from}
              onChange={(event) => {
                setFrom(event.target.value);
                setSelectedEdgeId(null);
              }}
              slotProps={{ inputLabel: { shrink: true } }}
              sx={{ minWidth: 150 }}
            />
            <TextField
              type="date"
              size="small"
              label="Bis"
              value={to}
              onChange={(event) => {
                setTo(event.target.value);
                setSelectedEdgeId(null);
              }}
              slotProps={{ inputLabel: { shrink: true } }}
              sx={{ minWidth: 150 }}
            />
            {(from || to) && (
              <Tooltip title="Zeitraum löschen">
                <IconButton
                  size="small"
                  onClick={() => {
                    setFrom("");
                    setTo("");
                    setSelectedEdgeId(null);
                  }}
                  aria-label="Zeitraum löschen"
                >
                  <CloseIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            )}

            <Box sx={{ flex: 1 }} />

            <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
              <Button
                size="small"
                variant={focusPath ? "contained" : "outlined"}
                startIcon={<GraphIcon />}
                onClick={handleShowAll}
                disabled={!focusPath}
                title="Fokus aufheben und den gesamten Graphen anzeigen"
              >
                Gesamtansicht
              </Button>
              <Button
                size="small"
                variant="outlined"
                startIcon={<ResetIcon />}
                onClick={resetFilters}
                disabled={!hasActiveFilters}
                title="Entitätstypen, Quelle und Zeitraum zurücksetzen"
              >
                Filter zurücksetzen
              </Button>
            </Stack>
          </Stack>

          <Stack
            direction="row"
            spacing={1}
            alignItems="center"
            flexWrap="wrap"
            useFlexGap
            role="group"
            aria-label="Entitätstypen filtern"
          >
            <Typography variant="caption" color="text.secondary" sx={{ mr: 0.25 }}>
              Entitätstyp:
            </Typography>
            {KNOWLEDGE_ENTITY_TYPES.map((type) => {
              const active = types.includes(type);
              const lastActive = active && types.length === 1;
              return (
                <Chip
                  key={type}
                  size="small"
                  label={KNOWLEDGE_ENTITY_TYPE_PLURALS[type]}
                  onClick={() => toggleType(type)}
                  color={active ? "primary" : "default"}
                  variant={active ? "filled" : "outlined"}
                  aria-pressed={active}
                  disabled={lastActive}
                  title={
                    lastActive
                      ? "Mindestens ein Entitätstyp muss aktiv bleiben."
                      : active
                        ? `${KNOWLEDGE_ENTITY_TYPE_LABELS[type]} ausblenden`
                        : `${KNOWLEDGE_ENTITY_TYPE_LABELS[type]} einblenden`
                  }
                />
              );
            })}
            <Button
              size="small"
              variant="text"
              startIcon={<RefreshIcon />}
              onClick={() => void fetchGraph()}
              disabled={loading || Boolean(dateError)}
              sx={{ ml: { sm: "auto" } }}
              title="Graph neu laden"
            >
              Aktualisieren
            </Button>
          </Stack>
        </Stack>
      </Paper>

      {dateError ? (
        <Alert severity="warning" sx={{ mb: 2 }}>
          {dateError} Bitte korrigiere den Zeitraum, um den Graphen zu laden.
        </Alert>
      ) : error ? (
        <Alert
          severity="error"
          sx={{ mb: 2 }}
          action={
            <Button
              color="inherit"
              size="small"
              onClick={() => void fetchGraph()}
              loading={loading}
            >
              Erneut versuchen
            </Button>
          }
        >
          {error}
        </Alert>
      ) : loading && !graph ? (
        <Paper
          variant="outlined"
          sx={{ p: 5, textAlign: "center", borderRadius: 2 }}
          role="status"
          aria-live="polite"
        >
          <CircularProgress size={28} />
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
            Wissensgraph wird geladen…
          </Typography>
        </Paper>
      ) : graph ? (
        <>
          {loading && (
            <LinearProgress
              aria-label="Wissensgraph wird aktualisiert"
              sx={{ mb: 1.5, borderRadius: 1 }}
            />
          )}

          {graph.nodes.length > 0 && flow.edgeCount > 0 ? (
            <>
              <Stack
                direction="row"
                spacing={1}
                alignItems="center"
                flexWrap="wrap"
                useFlexGap
                sx={{ mb: 1.25 }}
              >
                <Chip
                  size="small"
                  variant="outlined"
                  label={`${graph.nodes.length} ${graph.nodes.length === 1 ? "Entität" : "Entitäten"}`}
                />
                <Chip
                  size="small"
                  variant="outlined"
                  label={`${graph.edges.length} ${graph.edges.length === 1 ? "Verbindung" : "Verbindungen"}`}
                />
                {selectedFocusOption && (
                  <Chip
                    size="small"
                    color="primary"
                    variant="outlined"
                    icon={<FocusIcon />}
                    label={`Fokus: ${selectedFocusOption.label}`}
                    onDelete={handleShowAll}
                    deleteIcon={<CloseIcon />}
                    aria-label={`Fokus ${selectedFocusOption.label} aufheben`}
                  />
                )}
                {(graph.totalNodes > graph.nodes.length ||
                  graph.totalEdges > graph.edges.length) && (
                  <Typography variant="caption" color="text.secondary">
                    Gesamtgraph: {graph.totalNodes} Entitäten · {graph.totalEdges} Verbindungen
                  </Typography>
                )}
                {hasActiveFilters && (
                  <Chip
                    size="small"
                    variant="outlined"
                    color="info"
                    label="Filter aktiv"
                  />
                )}
              </Stack>

              <Box
                sx={{
                  display: "grid",
                  gridTemplateColumns: {
                    xs: "1fr",
                    lg: selectedEdge ? "minmax(0, 1fr) 372px" : "minmax(0, 1fr)",
                  },
                  gap: 2,
                  alignItems: "start",
                }}
              >
                <Box sx={{ minWidth: 0 }}>
                  <Box
                    aria-label="Wissensgraph"
                    sx={{
                      height: { xs: 420, sm: 540 },
                      width: "100%",
                      border: 1,
                      borderColor: "divider",
                      borderRadius: 2,
                      overflow: "hidden",
                      bgcolor: "background.default",
                      opacity: loading ? 0.65 : 1,
                      transition: "opacity 120ms ease",
                    }}
                  >
                    <ReactFlowProvider>
                      <GraphCanvas
                        nodes={flow.nodes}
                        edges={flow.edges}
                        fitKey={`${graphRevision}-${selectedEdge ? "panel" : "full"}-${active ? "active" : "hidden"}`}
                        onNodeClick={handleNodeClick}
                        onEdgeClick={handleEdgeClick}
                        onPaneClick={handlePaneClick}
                      />
                    </ReactFlowProvider>
                  </Box>

                  <Stack
                    direction="row"
                    spacing={1.25}
                    alignItems="center"
                    flexWrap="wrap"
                    useFlexGap
                    sx={{ mt: 1.25 }}
                  >
                    {KNOWLEDGE_ENTITY_TYPES.map((type) => (
                      <Stack
                        key={type}
                        direction="row"
                        spacing={0.5}
                        alignItems="center"
                        sx={{ flexShrink: 0 }}
                      >
                        <Box
                          aria-hidden
                          sx={{
                            width: 10,
                            height: 10,
                            borderRadius: "50%",
                            bgcolor: KNOWLEDGE_ENTITY_COLORS[type],
                          }}
                        />
                        <Typography variant="caption" color="text.secondary">
                          {KNOWLEDGE_ENTITY_TYPE_LABELS[type]}
                        </Typography>
                      </Stack>
                    ))}
                    <Stack
                      direction="row"
                      spacing={0.5}
                      alignItems="center"
                      sx={{ flexShrink: 0 }}
                    >
                      <Box
                        aria-hidden
                        sx={{
                          width: 26,
                          height: 0,
                          borderTop: "2px solid",
                          borderColor: "text.disabled",
                        }}
                      />
                      <Typography variant="caption" color="text.secondary">
                        Verbindung
                      </Typography>
                    </Stack>
                  </Stack>
                </Box>

                {selectedEdge && (
                  <Paper
                    variant="outlined"
                    component="aside"
                    aria-label="Belege der Verbindung"
                    sx={{
                      p: { xs: 1.5, sm: 1.75 },
                      borderRadius: 2,
                      minWidth: 0,
                      maxHeight: { xs: 480, lg: 540 },
                      overflowY: "auto",
                    }}
                  >
                    <Stack
                      direction="row"
                      spacing={1}
                      alignItems="flex-start"
                      justifyContent="space-between"
                    >
                      <Box sx={{ minWidth: 0 }}>
                        <Typography
                          variant="overline"
                          color="text.secondary"
                          component="div"
                          sx={{ lineHeight: 1.4, letterSpacing: 0.6 }}
                        >
                          Verbindung · ungerichtet · ungelabelt
                        </Typography>
                        <Typography
                          variant="subtitle1"
                          component="h3"
                          sx={{ fontWeight: 700, lineHeight: 1.35, overflowWrap: "anywhere" }}
                        >
                          {selectedEdgeSourceLabel} ↔ {selectedEdgeTargetLabel}
                        </Typography>
                      </Box>
                      <IconButton
                        size="small"
                        onClick={() => setSelectedEdgeId(null)}
                        aria-label="Evidenz schließen"
                      >
                        <CloseIcon fontSize="small" />
                      </IconButton>
                    </Stack>
                    <Stack
                      direction="row"
                      spacing={0.75}
                      alignItems="center"
                      flexWrap="wrap"
                      useFlexGap
                      sx={{ mt: 0.75 }}
                    >
                      <Chip
                        size="small"
                        variant="outlined"
                        label={`${selectedEdge.weight} gemeinsame${selectedEdge.weight === 1 ? "r" : ""} Beleg${selectedEdge.weight === 1 ? "" : "e"}`}
                      />
                    </Stack>
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      component="p"
                      sx={{ mt: 0.75, lineHeight: 1.55 }}
                    >
                      Beide Entitäten kommen in denselben destillierten Aussagen vor – die
                      Verbindung entsteht ausschließlich daraus.
                    </Typography>
                    <Box sx={{ mt: 1.5 }}>
                      {selectedEdge.evidence.length === 0 ? (
                        <Typography variant="body2" color="text.secondary">
                          Für diese Verbindung sind keine Belege gespeichert.
                        </Typography>
                      ) : (
                        <Stack spacing={1.25}>
                          {selectedEdge.evidence.map((evidence, index) => {
                            const sameText =
                              normalizeWhitespace(evidence.text) ===
                              normalizeWhitespace(evidence.quote);
                            return (
                              <Paper
                                key={`${evidence.sourceKey}-${evidence.unitId}-${index}`}
                                variant="outlined"
                                sx={{ p: 1.25, borderRadius: 1.5, minWidth: 0 }}
                              >
                                <Typography
                                  variant="caption"
                                  color="text.secondary"
                                  component="div"
                                  sx={{ fontWeight: 700, fontSize: "0.68rem", letterSpacing: 0.3 }}
                                >
                                  Gemeinsame Aussage
                                </Typography>
                                {evidence.text.trim() && !sameText && (
                                  <Typography
                                    variant="body2"
                                    component="p"
                                    sx={{
                                      m: 0,
                                      mt: 0.35,
                                      lineHeight: 1.65,
                                      overflowWrap: "anywhere",
                                    }}
                                  >
                                    <HighlightedText
                                      text={evidence.text}
                                      quote={evidence.quote}
                                    />
                                  </Typography>
                                )}
                                <Box
                                  sx={{
                                    mt: evidence.text.trim() && !sameText ? 1 : 0.5,
                                    p: 1,
                                    borderRadius: 1,
                                    borderLeft: "3px solid",
                                    borderLeftColor: "warning.main",
                                    bgcolor: alpha(
                                      theme.palette.warning.main,
                                      theme.palette.mode === "dark" ? 0.14 : 0.09
                                    ),
                                  }}
                                >
                                  <Typography
                                    variant="caption"
                                    color="text.secondary"
                                    component="div"
                                    sx={{ fontSize: "0.68rem", fontWeight: 700 }}
                                  >
                                    Belegzitat
                                  </Typography>
                                  <Typography
                                    variant="body2"
                                    component="p"
                                    sx={{
                                      m: 0,
                                      mt: 0.25,
                                      fontStyle: "italic",
                                      lineHeight: 1.65,
                                      overflowWrap: "anywhere",
                                      whiteSpace: "pre-wrap",
                                    }}
                                  >
                                    <HighlightedText
                                      text={evidence.quote}
                                      quote={evidence.quote}
                                    />
                                  </Typography>
                                </Box>
                                <Stack
                                  direction="row"
                                  spacing={0.75}
                                  alignItems="center"
                                  flexWrap="wrap"
                                  useFlexGap
                                  sx={{ mt: 1 }}
                                >
                                  <Chip
                                    size="small"
                                    variant="outlined"
                                    label={evidence.sourceTitle || "Quelle"}
                                    sx={{ height: 22, maxWidth: "100%", fontSize: "0.7rem" }}
                                  />
                                  {evidence.sourceDate && (
                                    <Chip
                                      size="small"
                                      variant="outlined"
                                      label={formatDay(evidence.sourceDate)}
                                      sx={{ height: 22, fontSize: "0.7rem" }}
                                    />
                                  )}
                                  <Box sx={{ flex: 1 }} />
                                  <Button
                                    size="small"
                                    variant="outlined"
                                    startIcon={<OpenInNewIcon />}
                                    onClick={() =>
                                      openEvidence({
                                        sourceKey: evidence.sourceKey,
                                        sourceTitle: evidence.sourceTitle,
                                        sourceDate: evidence.sourceDate,
                                        quote: evidence.quote,
                                        anchor: evidence.anchor,
                                        noteId: evidence.noteId,
                                      })
                                    }
                                    aria-label={`Beleg ansehen: ${evidence.sourceTitle || "Quelle"}`}
                                  >
                                    Beleg ansehen
                                  </Button>
                                </Stack>
                              </Paper>
                            );
                          })}
                        </Stack>
                      )}
                    </Box>
                  </Paper>
                )}
              </Box>
            </>
          ) : (
            renderEmptyState()
          )}
        </>
      ) : null}

      {evidenceTarget && (
        <SourceEvidenceDialog
          target={evidenceTarget}
          onClose={() => setEvidenceTarget(null)}
        />
      )}
    </Box>
  );
}
