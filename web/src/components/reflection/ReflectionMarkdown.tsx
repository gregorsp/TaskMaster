import { useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Box, type SxProps, type Theme } from "@mui/material";

interface ReflectionMarkdownProps {
  children: string;
  /** Kompaktere Typografie für Chatblasen; Standard ist die Dialog-/Seitenansicht. */
  compact?: boolean;
}

const compactStyles = {
  color: "text.primary",
  fontSize: "0.875rem",
  lineHeight: 1.55,
  overflowWrap: "anywhere",
  "& > :first-of-type": { mt: 0 },
  "& > :last-child": { mb: 0 },
  "& h1": { fontSize: "1.2rem", fontWeight: 700, lineHeight: 1.35, mt: 1.5, mb: 0.75 },
  "& h2": { fontSize: "1.08rem", fontWeight: 700, lineHeight: 1.4, mt: 1.5, mb: 0.6 },
  "& h3": { fontSize: "0.98rem", fontWeight: 600, mt: 1.25, mb: 0.5 },
  "& h4, & h5, & h6": { fontSize: "0.9rem", fontWeight: 600, mt: 1, mb: 0.4 },
  "& p": { my: 0.75 },
  "& ul, & ol": { pl: 2.5, my: 0.75 },
  "& li": { my: 0.25 },
  "& li > p": { my: 0.25 },
  "& a": {
    color: "primary.main",
    textDecoration: "underline",
    textUnderlineOffset: 2,
    "&:hover": { textDecorationThickness: 2 },
  },
  "& code": {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    bgcolor: "action.selected",
    px: 0.6,
    py: 0.15,
    borderRadius: 0.6,
    fontSize: "0.86em",
  },
  "& pre": {
    bgcolor: "action.selected",
    p: 1.25,
    borderRadius: 1.25,
    overflowX: "auto",
    my: 1,
    "& code": { bgcolor: "transparent", p: 0 },
  },
  "& blockquote": {
    borderLeft: "3px solid",
    borderColor: "primary.main",
    pl: 1.25,
    my: 1,
    color: "text.secondary",
    "& > :first-of-type": { mt: 0 },
    "& > :last-of-type": { mb: 0 },
  },
  "& hr": { my: 1.5, border: 0, borderTop: 1, borderColor: "divider" },
  "& img": { maxWidth: "100%", height: "auto", borderRadius: 1 },
  "& table": {
    borderCollapse: "collapse",
    width: "100%",
    my: 0,
    fontSize: "0.82rem",
    "& th, & td": {
      border: 1,
      borderColor: "divider",
      px: 0.75,
      py: 0.5,
      textAlign: "left",
      verticalAlign: "top",
    },
    "& th": { bgcolor: "action.selected", fontWeight: 600, whiteSpace: "nowrap" },
  },
  "& input[type='checkbox']": { accentColor: "primary.main", mr: 0.75 },
} satisfies SxProps<Theme>;

const fullStyles = {
  color: "text.primary",
  fontSize: "0.95rem",
  lineHeight: 1.7,
  overflowWrap: "anywhere",
  "& > :first-of-type": { mt: 0 },
  "& > :last-child": { mb: 0 },
  "& h1": { fontSize: "1.55rem", fontWeight: 700, lineHeight: 1.3, mt: 2.5, mb: 1.25 },
  "& h2": { fontSize: "1.28rem", fontWeight: 700, lineHeight: 1.35, mt: 2.5, mb: 1 },
  "& h3": { fontSize: "1.08rem", fontWeight: 600, lineHeight: 1.4, mt: 2, mb: 0.75 },
  "& h4, & h5, & h6": { fontSize: "0.98rem", fontWeight: 600, mt: 1.75, mb: 0.5 },
  "& p": { my: 1.25 },
  "& ul, & ol": { pl: 3, my: 1.25 },
  "& li": { my: 0.5 },
  "& li > p": { my: 0.25 },
  "& a": {
    color: "primary.main",
    textDecoration: "underline",
    textUnderlineOffset: 2,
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
 * Markdown-Renderer für Reflexionsantworten und gespeicherte Reflexionen.
 * Externe `http(s)`-Links öffnen in einem neuen Tab; relative Links bleiben normal.
 */
export function ReflectionMarkdown({ children, compact = false }: ReflectionMarkdownProps) {
  const components = useMemo<Components>(
    () => ({
      a({ node: _node, href, children: linkChildren, ...rest }) {
        const external = typeof href === "string" && /^https?:\/\//i.test(href);
        return (
          <a
            {...rest}
            href={href}
            {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
          >
            {linkChildren}
          </a>
        );
      },
      table({ node: _node, ...props }) {
        return (
          <Box sx={{ overflowX: "auto", my: compact ? 1 : 1.5 }}>
            <table {...props} />
          </Box>
        );
      },
    }),
    [compact]
  );

  return (
    <Box sx={compact ? compactStyles : fullStyles}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {children}
      </ReactMarkdown>
    </Box>
  );
}
