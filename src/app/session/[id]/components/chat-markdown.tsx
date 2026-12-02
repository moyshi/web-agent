import React from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Markdown for the chat panel: react-markdown + GitHub-flavoured Markdown
 * (tables, task lists, strikethrough, autolinks). React elements only: raw
 * HTML in the text is not rendered and unsafe URLs are dropped by
 * react-markdown's default urlTransform. Links open in a new tab (http(s)
 * only); images are not loaded, their alt text is shown instead.
 */

const remarkPlugins = [remarkGfm];

const components: Components = {
  h1: ({ children }) => <p className="text-[15px] font-semibold">{children}</p>,
  h2: ({ children }) => <p className="text-[15px] font-semibold">{children}</p>,
  h3: ({ children }) => <p className="font-semibold">{children}</p>,
  h4: ({ children }) => <p className="font-semibold">{children}</p>,
  h5: ({ children }) => <p className="font-semibold">{children}</p>,
  h6: ({ children }) => <p className="font-semibold">{children}</p>,
  p: ({ children }) => <p>{children}</p>,
  ul: ({ className, children }) => (
    <ul
      className={
        className?.includes("contains-task-list") ? "list-none space-y-1 pl-1" : "list-disc space-y-1 pl-5"
      }
    >
      {children}
    </ul>
  ),
  ol: ({ children, start }) => (
    <ol start={start} className="list-decimal space-y-1 pl-5">
      {children}
    </ol>
  ),
  input: ({ type, checked }) =>
    type === "checkbox" ? (
      <input type="checkbox" checked={!!checked} disabled readOnly className="mr-1.5 align-middle" />
    ) : null,
  strong: ({ children }) => <strong className="font-semibold">{children}</strong>,
  code: ({ children }) => (
    <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">{children}</code>
  ),
  pre: ({ children }) => (
    <pre className="scrollbar-thin overflow-x-auto rounded-lg border bg-background/80 px-3 py-2 font-mono text-[11.5px] leading-relaxed text-foreground/90 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-[1em]">
      {children}
    </pre>
  ),
  blockquote: ({ children }) => (
    <blockquote className="space-y-1 border-l-2 pl-3 text-muted-foreground">{children}</blockquote>
  ),
  a: ({ href, children }) =>
    href && /^https?:\/\//i.test(href) ? (
      <a href={href} target="_blank" rel="noreferrer" className="text-primary underline underline-offset-2">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => (alt ? <span className="text-muted-foreground">[{alt}]</span> : null),
  hr: () => <hr className="border-border" />,
  table: ({ children }) => (
    <div className="scrollbar-thin overflow-x-auto rounded-lg border">
      <table className="w-full border-collapse text-[12.5px]">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-muted/60">{children}</thead>,
  tr: ({ children }) => <tr className="border-b last:border-b-0">{children}</tr>,
  th: ({ children, style }) => (
    <th style={style} className="whitespace-nowrap px-2.5 py-1.5 text-left font-semibold">
      {children}
    </th>
  ),
  td: ({ children, style }) => (
    <td style={style} className="px-2.5 py-1.5 align-top">
      {children}
    </td>
  ),
};

export function ChatMarkdown({ text }: { text: string }) {
  return (
    <div className="space-y-2.5 break-words text-[13px] leading-relaxed text-foreground [&_li_ol]:mt-1 [&_li_ul]:mt-1">
      <Markdown remarkPlugins={remarkPlugins} components={components}>
        {text}
      </Markdown>
    </div>
  );
}
