import { useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Box, type SxProps, type Theme } from "@mui/material";

interface WikiMarkdownProps {
  body: string;
  /** Pfad der aktuell angezeigten Seite – Basis für relative `.md`-Links. */
  currentPath: string;
  onNavigate: (path: string) => void;
  onLinkIssue: (message: string) => void;
  /**
   * Titel der Seite, wie er bereits in der Seiten-Überschrift steht. Ein
   * führendes, identisches Markdown-H1 wird ausgeblendet (Defensive, falls der
   * Compiler noch einen Titel im Body ausliefert; die Überschrift bleibt die
   * Chrome-Überschrift).
   */
  title?: string | null;
}

function normalizeHeadingText(value: string): string {
  return value
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Entfernt ein führendes H1 aus dem Body, wenn es denselben Titel wie die
 * Seiten-Überschrift trägt. Andere H1 (oder fehlende Titelangabe) bleiben
 * unangetastet.
 */
export function stripLeadingDuplicateHeading(
  body: string,
  title: string | null | undefined
): string {
  const normalizedTitle = normalizeHeadingText(title ?? "");
  if (!normalizedTitle) return body;
  const match = /^\s*#\s+(.+?)\s*(?:\r?\n|$)/.exec(body);
  if (!match) return body;
  if (normalizeHeadingText(match[1] ?? "") !== normalizedTitle) return body;
  return body.slice(match[0].length).replace(/^(?:\r?\n)+/, "");
}

export type WikiHrefResolution =
  | { kind: "external"; href: string }
  | { kind: "page"; path: string }
  | { kind: "default" }
  | { kind: "invalid"; reason: string };

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Löst einen Link aus einer Wiki-Seite auf:
 * - `http(s)` → externer Link (neuer Tab)
 * - relative Links auf `.md` → Pfad relativ zum aktuellen Seitenverzeichnis
 * - Sprungmarken/mailto/tel → unverändert
 * - alles andere (oder Pfade außerhalb `wiki/` bzw. `reviews/`) → ungültig
 */
export function resolveWikiHref(currentPath: string, href: string | undefined): WikiHrefResolution {
  const raw = (href ?? "").trim();
  if (!raw) return { kind: "invalid", reason: "Der Link hat kein Ziel." };
  if (/^https?:\/\//i.test(raw)) return { kind: "external", href: raw };
  if (raw.startsWith("#") || /^(mailto|tel):/i.test(raw)) return { kind: "default" };

  const withoutFragment = raw.split("#")[0]?.split("?")[0]?.trim() ?? "";
  if (!withoutFragment) return { kind: "default" };

  const decoded = safeDecode(withoutFragment);
  if (!decoded.toLowerCase().endsWith(".md")) {
    return { kind: "invalid", reason: "Nur Wiki-Seiten (.md) können hier geöffnet werden." };
  }

  const isRootRelative = decoded.startsWith("/");
  const baseSegments = isRootRelative ? [] : currentPath.split("/").slice(0, -1);
  const resolved: string[] = [...baseSegments];

  for (const segment of decoded.replace(/^\/+/, "").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (resolved.length === 0) {
        return { kind: "invalid", reason: "Der Link zeigt aus dem Wiki heraus." };
      }
      resolved.pop();
      continue;
    }
    if (segment.includes("\\") || segment.includes("\0")) {
      return { kind: "invalid", reason: "Der Link enthält ein ungültiges Ziel." };
    }
    resolved.push(segment);
  }

  const target = resolved.join("/");
  if (!target.startsWith("wiki/") && !target.startsWith("reviews/")) {
    return { kind: "invalid", reason: "Nur Seiten unter wiki/ oder reviews/ können geöffnet werden." };
  }
  return { kind: "page", path: target };
}

const markdownStyles = {
  color: "text.primary",
  fontSize: "0.95rem",
  lineHeight: 1.7,
  overflowWrap: "anywhere",
  "& > :first-of-type": { mt: 0 },
  "& > :last-child": { mb: 0 },
  "& h1": { fontSize: "1.55rem", fontWeight: 700, lineHeight: 1.3, mt: 3, mb: 1.25 },
  "& h2": { fontSize: "1.28rem", fontWeight: 700, lineHeight: 1.35, mt: 2.75, mb: 1 },
  "& h3": { fontSize: "1.08rem", fontWeight: 600, lineHeight: 1.4, mt: 2.25, mb: 0.75 },
  "& h4, & h5, & h6": { fontSize: "0.98rem", fontWeight: 600, mt: 2, mb: 0.5 },
  "& p": { my: 1.25 },
  "& ul, & ol": { pl: 3, my: 1.25 },
  "& li": { my: 0.5 },
  "& li > p": { my: 0.25 },
  "& li.task-list-item": { listStyle: "none", ml: -2 },
  "& ul.contains-task-list": { pl: 0.5 },
  "& a": {
    color: "primary.main",
    textDecoration: "underline",
    textUnderlineOffset: 2,
    cursor: "pointer",
    "&:hover": { textDecorationThickness: 2 },
  },
  "& code": {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    bgcolor: "action.hover",
    px: 0.75,
    py: 0.25,
    borderRadius: 0.75,
    fontSize: "0.86em",
  },
  "& pre": {
    bgcolor: "action.hover",
    p: 1.75,
    borderRadius: 1.5,
    overflowX: "auto",
    my: 1.5,
    border: 1,
    borderColor: "divider",
    "& code": { bgcolor: "transparent", p: 0 },
  },
  "& blockquote": {
    borderLeft: "3px solid",
    borderColor: "primary.main",
    pl: 1.75,
    my: 1.5,
    color: "text.secondary",
    "& > :first-of-type": { mt: 0 },
    "& > :last-of-type": { mb: 0 },
  },
  "& hr": { my: 2.5, border: 0, borderTop: 1, borderColor: "divider" },
  "& img": { maxWidth: "100%", height: "auto", borderRadius: 1 },
  "& table": {
    borderCollapse: "collapse",
    width: "100%",
    my: 0,
    fontSize: "0.88rem",
    "& th, & td": {
      border: 1,
      borderColor: "divider",
      px: 1.25,
      py: 0.75,
      textAlign: "left",
      verticalAlign: "top",
    },
    "& th": { bgcolor: "action.hover", fontWeight: 600, whiteSpace: "nowrap" },
  },
  "& input[type='checkbox']": { accentColor: "primary.main", mr: 0.75 },
} satisfies SxProps<Theme>;

/**
 * Markdown-Renderer für Wiki-Seiten. Interne relative `.md`-Links werden nicht
 * an den Browser weitergereicht, sondern als Seitenwechsel im Wiki behandelt.
 * Externe `http(s)`-Links öffnen in einem neuen Tab.
 */
export function WikiMarkdown({
  body,
  currentPath,
  onNavigate,
  onLinkIssue,
  title,
}: WikiMarkdownProps) {
  const content = useMemo(() => stripLeadingDuplicateHeading(body, title), [body, title]);
  const components = useMemo<Components>(
    () => ({
      a({ node: _node, href, children, ...rest }) {
        const target = resolveWikiHref(currentPath, href);
        if (target.kind === "external") {
          return (
            <a href={target.href} target="_blank" rel="noopener noreferrer" {...rest}>
              {children}
            </a>
          );
        }
        if (target.kind === "default") {
          return (
            <a href={href} {...rest}>
              {children}
            </a>
          );
        }
        if (target.kind === "invalid") {
          return (
            <a
              href={href}
              onClick={(event) => {
                event.preventDefault();
                onLinkIssue(target.reason);
              }}
              {...rest}
            >
              {children}
            </a>
          );
        }
        return (
          <a
            href={href}
            onClick={(event) => {
              event.preventDefault();
              onNavigate(target.path);
            }}
            {...rest}
          >
            {children}
          </a>
        );
      },
      table({ node: _node, ...props }) {
        return (
          <Box sx={{ overflowX: "auto", my: 1.5 }}>
            <table {...props} />
          </Box>
        );
      },
    }),
    [currentPath, onNavigate, onLinkIssue]
  );

  return (
    <Box sx={markdownStyles}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {content}
      </ReactMarkdown>
    </Box>
  );
}
