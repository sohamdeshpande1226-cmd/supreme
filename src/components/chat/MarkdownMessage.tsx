"use client";

import { memo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { CheckIcon, CopyIcon } from "@/components/icons";

/** Copy button shown on code blocks. */
function CodeBlockCopy({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard blocked: leave the button unpressed rather than lying.
    }
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={copied ? "Code copied" : "Copy code"}
      className="absolute top-2 right-2 inline-flex items-center gap-1 rounded-lg bg-surface/80 px-2 py-1 text-[11px] text-muted backdrop-blur-sm transition-colors hover:text-ink"
    >
      {copied ? <CheckIcon width={13} height={13} /> : <CopyIcon width={13} height={13} />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}

interface MarkdownMessageProps {
  content: string;
}

/**
 * Renders AI replies as markdown so code blocks, lists, tables and emphasis
 * read properly instead of showing raw syntax.
 */
export const MarkdownMessage = memo(function MarkdownMessage({
  content,
}: MarkdownMessageProps) {
  return (
    <div className="text-[15px] leading-relaxed break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => <p className="my-2 first:mt-0 last:mb-0">{children}</p>,
          strong: ({ children }) => (
            <strong className="font-semibold text-ink">{children}</strong>
          ),
          em: ({ children }) => <em className="italic">{children}</em>,

          ul: ({ children }) => (
            <ul className="my-2 list-disc space-y-1 pl-5 marker:text-muted">{children}</ul>
          ),
          ol: ({ children }) => (
            <ol className="my-2 list-decimal space-y-1 pl-5 marker:text-muted">{children}</ol>
          ),

          a: ({ children, href }) => (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent underline underline-offset-2 hover:opacity-80"
            >
              {children}
            </a>
          ),

          h1: ({ children }) => (
            <h1 className="mt-4 mb-2 text-lg font-semibold text-ink first:mt-0">{children}</h1>
          ),
          h2: ({ children }) => (
            <h2 className="mt-4 mb-2 text-base font-semibold text-ink first:mt-0">{children}</h2>
          ),
          h3: ({ children }) => (
            <h3 className="mt-3 mb-1.5 text-[15px] font-semibold text-ink first:mt-0">
              {children}
            </h3>
          ),

          blockquote: ({ children }) => (
            <blockquote className="my-2 border-l-2 border-accent/50 pl-3 text-muted">
              {children}
            </blockquote>
          ),

          hr: () => <hr className="my-4 border-line" />,

          table: ({ children }) => (
            <div className="my-3 overflow-x-auto">
              <table className="w-full border-collapse text-sm">{children}</table>
            </div>
          ),
          th: ({ children }) => (
            <th className="border border-line bg-elevated px-3 py-2 text-left font-medium">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="border border-line px-3 py-2 align-top">{children}</td>
          ),

          // Inline code and fenced code blocks share the `code` component, so
          // they are separated by checking for a newline in the source.
          code: ({ className, children }) => {
            const text = String(children);
            const isBlock = text.includes("\n") || className?.includes("language-");

            if (!isBlock) {
              return (
                <code className="rounded-md bg-elevated px-1.5 py-0.5 font-mono text-[13px] text-accent">
                  {children}
                </code>
              );
            }

            return (
              <div className="group relative my-3">
                <pre className="overflow-x-auto rounded-xl border border-line bg-canvas p-3.5 text-[13px] leading-relaxed">
                  <code className="font-mono">{children}</code>
                </pre>
                <CodeBlockCopy code={text} />
              </div>
            );
          },

          pre: ({ children }) => <>{children}</>,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});