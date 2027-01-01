import { useMemo } from "react";
import { Link } from "react-router-dom";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Box, type SxProps, type Theme } from "@mui/material";

interface MarkdownProps {
  children: string;
  color?: string;
  onToggleTask?: (next: string) => void;
  sx?: SxProps<Theme>;
}

const markdownStyles = {
  fontSize: "0.875rem",
  lineHeight: 1.43,
  "& p": { my: 1 },
  "& ul, & ol": { pl: 2.5, my: 1 },
  "& li": { my: 0.25 },
  "& li.task-list-item": { listStyle: "none", ml: 0 },
  "& ul.contains-task-list": { pl: 0.25 },
  "& h1, & h2, & h3, & h4, & h5, & h6": { fontWeight: 600, fontSize: "inherit", my: 1 },
  "& code": { fontFamily: "monospace", bgcolor: "rgba(127,127,127,0.15)", px: 0.5, borderRadius: 0.5, fontSize: "0.85em" },
  "& pre": { bgcolor: "rgba(127,127,127,0.15)", p: 1.5, borderRadius: 1, overflowX: "auto", my: 1, "& code": { bgcolor: "transparent", p: 0 } },
  "& a": { color: "primary.main" },
  "& blockquote": { borderLeft: "3px solid", borderColor: "divider", pl: 1.5, my: 1 },
  "& hr": { my: 1.5, borderColor: "divider" },
  "& img": { maxWidth: "100%" },
  "& table": { borderCollapse: "collapse", my: 1, "& th, & td": { border: "1px solid", borderColor: "divider", px: 1, py: 0.5 } },
  "& input[type='checkbox']": { accentColor: "primary.main", cursor: "pointer", mr: 0.75 },
} satisfies SxProps<Theme>;

function toClass(className: string | string[] | undefined): string | undefined {
  if (Array.isArray(className)) return className.join(" ");
  return className;
}

function toggleTaskLine(text: string, line: number): string {
  const lines = text.split("\n");
  const index = line - 1;
  if (index < 0 || index >= lines.length) return text;
  const current = lines[index];
  const match = current.match(/^(\s*[-*+]\s+)\[([ xX])\]/);
  if (!match) return text;
  const next = match[2].toLowerCase() === "x" ? " " : "x";
  lines[index] = `${match[1]}[${next}]${current.slice(match[0].length)}`;
  return lines.join("\n");
}

/* -------------------------------------------------------------------------- */
/* Blöße relative App-Pfade klickbar machen                                    */
/* -------------------------------------------------------------------------- */

interface MarkdownAstNode {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownAstNode[];
}

/** Knoten, deren Text nicht in bloße Pfad-Links umgewandelt werden darf. */
const BARE_LINK_SKIP_TYPES = new Set([
  "link",
  "linkReference",
  "definition",
  "code",
  "inlineCode",
  "html",
  "image",
  "imageReference",
]);

/**
 * Erkennt bloße relative App-Pfade wie `/task-suggestions`, `/notes?note=…` oder
 * `/source?key=…` in Textknoten. Absolute `http(s)://`-URLs erkennt remark-gfm
 * bereits als Autolinks; hier geht es um Pfade ohne Markdown-Syntax. Satzzeichen
 * am Pfadende bleiben als Text stehen.
 */
const BARE_RELATIVE_PATH_PATTERN =
  /(^|[\s(["'„“])(\/(?!\/)[A-Za-z][A-Za-z0-9_\-./?=&%#:~+]*)/g;

function splitBareRelativePaths(value: string): MarkdownAstNode[] | null {
  if (!value.includes("/")) return null;
  const pattern = new RegExp(BARE_RELATIVE_PATH_PATTERN.source, "g");
  const nodes: MarkdownAstNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    const prefix = match[1] ?? "";
    const path = match[2].replace(/[.,;:!?]+$/, "");
    if (path.length <= 1) continue;
    const pathStart = match.index + prefix.length;
    if (pathStart > cursor) {
      nodes.push({ type: "text", value: value.slice(cursor, pathStart) });
    }
    nodes.push({ type: "link", url: path, children: [{ type: "text", value: path }] });
    cursor = pathStart + path.length;
  }
  if (nodes.length === 0) return null;
  if (cursor < value.length) nodes.push({ type: "text", value: value.slice(cursor) });
  return nodes;
}

function transformBareRelativeLinks(children: MarkdownAstNode[]): MarkdownAstNode[] {
  const next: MarkdownAstNode[] = [];
  for (const child of children) {
    if (child.type === "text" && typeof child.value === "string") {
      const parts = splitBareRelativePaths(child.value);
      if (parts) {
        next.push(...parts);
        continue;
      }
    } else if (child.children && !BARE_LINK_SKIP_TYPES.has(child.type)) {
      child.children = transformBareRelativeLinks(child.children);
    }
    next.push(child);
  }
  return next;
}

/**
 * Kleines remark-Plugin: macht bloße relative App-Pfade als echte Links
 * klickbar. Bestehende Markdown-Links, GFM-Autolinks, Code-Spans/-blöcke und
 * Aufgaben-Checkboxen bleiben unberührt (Text in Links/Code wird übersprungen).
 */
function remarkBareRelativeLinks() {
  return (tree: unknown) => {
    const root = tree as MarkdownAstNode;
    if (Array.isArray(root.children)) {
      root.children = transformBareRelativeLinks(root.children);
    }
  };
}

export function Markdown({ children, color = "text.secondary", onToggleTask, sx }: MarkdownProps) {
  const components = useMemo<Components>(() => {
    const link: Components["a"] = ({ href, children: linkChildren, node: _node, ...rest }) => {
      const target = typeof href === "string" ? href : "";
      // Interne App-Pfade über den React-Router (kein Full-Reload).
      if (target.startsWith("/") && !target.startsWith("//")) {
        return (
          <Link to={target} {...rest} onClick={(event) => event.stopPropagation()}>
            {linkChildren}
          </Link>
        );
      }
      // Externe Links öffnen in einem neuen Tab.
      if (/^https?:\/\//i.test(target) || target.startsWith("//")) {
        return (
          <a
            href={target}
            target="_blank"
            rel="noopener noreferrer"
            {...rest}
            onClick={(event) => event.stopPropagation()}
          >
            {linkChildren}
          </a>
        );
      }
      // mailto:, Anker (#…) u. ä. unverändert als normaler Link.
      return (
        <a href={target || undefined} {...rest} onClick={(event) => event.stopPropagation()}>
          {linkChildren}
        </a>
      );
    };

    const base: Components = { a: link };
    if (!onToggleTask) return base;
    return {
      ...base,
      li(props) {
        const { node, className, ...rest } = props;
        const isTaskItem = String(className ?? "").split(" ").includes("task-list-item");
        if (!isTaskItem || !node?.position) {
          return <li className={toClass(className)} onClick={(e) => e.stopPropagation()} {...rest} />;
        }
        const line = node.position.start.line;
        return (
          <li
            className={toClass(className)}
            style={{ cursor: "pointer" }}
            onClick={(e) => {
              e.stopPropagation();
              const next = toggleTaskLine(children, line);
              if (next !== children) onToggleTask(next);
            }}
          >
            {rest.children}
          </li>
        );
      },
      input(props) {
        const { node: _node, disabled: _disabled, ...rest } = props;
        if (rest.type === "checkbox") {
          return <input {...rest} readOnly />;
        }
        return <input {...rest} />;
      },
    };
  }, [onToggleTask, children]);

  return (
    <Box sx={[{ color }, markdownStyles, ...(Array.isArray(sx) ? sx : [sx])]}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBareRelativeLinks]}
        components={components}
      >
        {children}
      </ReactMarkdown>
    </Box>
  );
}
