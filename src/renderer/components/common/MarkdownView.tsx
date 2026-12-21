import {
  Children,
  isValidElement,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Code2, Copy, GitBranch } from 'lucide-react';

import { slugifyHeading } from '@renderer/utils/markdown-toc';

function extractNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractNodeText).join('');
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return Children.toArray(node).map(extractNodeText).join('');
}

interface MarkdownViewProps {
  content: string;
  className?: string;
  headingIds?: boolean;
  richLayout?: boolean;
  compact?: boolean;
}

function MermaidBlock({ code }: { code: string }) {
  const rawId = useId();
  const safeDomId = useMemo(
    () => `mermaid_${rawId.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    [rawId],
  );
  const [svg, setSvg] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [theme, setTheme] = useState<'dark' | 'light'>(() =>
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light'
      ? 'light'
      : 'dark',
  );

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => {
      setTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setRenderError(null);

    void import('mermaid')
      .then(async (mod) => {
        const mermaid = mod.default;
        mermaid.initialize({
          startOnLoad: false,
          theme: theme === 'light' ? 'default' : 'dark',
          securityLevel: 'strict',
        });
        const uniqueId = `${safeDomId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const result = await mermaid.render(uniqueId, code);
        if (!cancelled) {
          setSvg(result.svg);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setSvg(null);
          setRenderError(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [code, safeDomId, theme]);

  function handleCopy() {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div
      data-testid="mermaid-block"
      className="my-2 rounded-[0.45rem] bg-bg-inset border border-border-subtle overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 px-2.5 py-1 border-b border-border-subtle bg-bg-elevated text-[0.72rem] text-text-muted">
        <span className="inline-flex items-center gap-1 mono">
          <GitBranch className="w-3 h-3 text-brand-primary" />
          mermaid
        </span>
        <div className="flex items-center gap-2">
          {svg ? (
            <button
              type="button"
              onClick={() => setShowSource((prev) => !prev)}
              className="inline-flex items-center gap-1 text-text-secondary hover:text-text-primary cursor-pointer whitespace-nowrap shrink-0"
            >
              <Code2 className="w-3 h-3" />
              <span>{showSource ? '查看图表' : '查看源码'}</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 text-text-secondary hover:text-text-primary cursor-pointer whitespace-nowrap shrink-0"
          >
            {copied ? <Check className="w-3 h-3 text-status-success" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>

      {svg && !showSource ? (
        <div
          data-testid="mermaid-svg-preview"
          className="p-3 overflow-x-auto flex justify-center bg-bg-surface"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <div className="flex flex-col">
          {renderError ? (
            <div className="px-2.5 py-1.5 text-[0.72rem] text-status-warning bg-tint-warning border-b border-border-subtle">
              图表预览不可用，已回退源码展示
            </div>
          ) : null}
          <pre className="mono m-0 p-2.5 overflow-x-auto text-[0.8rem] leading-relaxed text-text-primary">
            <code>{code}</code>
          </pre>
        </div>
      )}
    </div>
  );
}

function CodeBlock({
  className,
  children,
  richLayout = false,
}: {
  className?: string;
  children?: ReactNode;
  richLayout?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [highlightedHtml, setHighlightedHtml] = useState<string | null>(null);
  const text = String(children ?? '').replace(/\n$/, '');
  const lang = className?.replace('language-', '').trim().toLowerCase() || '';
  const isBlock = Boolean(className) || text.includes('\n');

  useEffect(() => {
    if (!richLayout || !isBlock || lang === 'mermaid' || !text.trim()) {
      setHighlightedHtml(null);
      return;
    }
    let cancelled = false;
    const theme =
      typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light'
        ? 'github-light'
        : 'github-dark';
    void import('shiki')
      .then((shiki) => shiki.codeToHtml(text, { lang: lang || 'text', theme }))
      .then((html) => {
        if (!cancelled) setHighlightedHtml(html);
      })
      .catch(() => {
        if (!cancelled) setHighlightedHtml(null);
      });
    return () => {
      cancelled = true;
    };
  }, [richLayout, isBlock, lang, text]);

  if (isBlock && lang === 'mermaid') {
    return <MermaidBlock code={text} />;
  }

  if (!isBlock) {
    return (
      <code className="mono px-1 py-0.5 rounded-[0.25rem] bg-bg-inset border border-border-subtle text-[0.82em] break-words [overflow-wrap:anywhere]">
        {children}
      </code>
    );
  }

  function handleCopy() {
    void navigator.clipboard?.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="relative my-2 rounded-[0.45rem] bg-bg-inset border border-border-subtle overflow-hidden">
      <div className="flex items-center justify-between px-2.5 py-1 border-b border-border-subtle bg-bg-elevated text-[0.72rem] text-text-muted">
        <span className="mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 text-text-secondary hover:text-text-primary cursor-pointer whitespace-nowrap shrink-0"
        >
          {copied ? <Check className="w-3 h-3 text-status-success" /> : <Copy className="w-3 h-3" />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      {highlightedHtml ? (
        <div
          className="mono p-2.5 overflow-x-auto text-[0.8rem] leading-relaxed [&_pre]:!m-0 [&_pre]:!p-0 [&_pre]:!bg-transparent"
          dangerouslySetInnerHTML={{ __html: highlightedHtml }}
        />
      ) : (
        <pre className="mono m-0 p-2.5 overflow-x-auto text-[0.8rem] leading-relaxed text-text-primary">
          <code>{text}</code>
        </pre>
      )}
    </div>
  );
}

export function MarkdownView({
  content,
  className = '',
  headingIds = false,
  richLayout = false,
  compact = false,
}: MarkdownViewProps) {
  const slugCount = new Map<string, number>();
  const allocateHeadingId = (children: ReactNode): string | undefined => {
    if (!headingIds) return undefined;
    const base = slugifyHeading(extractNodeText(children));
    const seen = slugCount.get(base) ?? 0;
    slugCount.set(base, seen + 1);
    return seen === 0 ? base : `${base}-${seen + 1}`;
  };

  const containerSizeClass = compact
    ? 'text-[0.8rem] leading-snug space-y-1.5'
    : `text-[0.88rem] leading-relaxed ${richLayout ? 'space-y-3' : 'space-y-2'}`;

  return (
    <div
      className={`text-text-primary min-w-0 break-words [overflow-wrap:anywhere] ${containerSizeClass} ${className}`}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          code: ({ className: cName, children }) => (
            <CodeBlock className={cName} richLayout={richLayout}>
              {children}
            </CodeBlock>
          ),
          p: ({ children }) => <p className="m-0">{children}</p>,
          ul: ({ children }) => (
            <ul className={`m-0 list-disc ${compact ? 'pl-4 space-y-0.5' : 'pl-5 space-y-1'}`}>
              {children}
            </ul>
          ),
          ol: ({ children }) => (
            <ol className={`m-0 list-decimal ${compact ? 'pl-4 space-y-0.5' : 'pl-5 space-y-1'}`}>
              {children}
            </ol>
          ),
          h1: ({ children }) => (
            <h1
              id={allocateHeadingId(children)}
              className={
                richLayout
                  ? 'm-0 pt-2 pb-1 text-[1.22rem] font-bold border-b border-border-subtle scroll-mt-4'
                  : compact
                    ? 'm-0 text-[0.86rem] font-bold'
                    : 'm-0 text-[1rem] font-bold'
              }
            >
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2
              id={allocateHeadingId(children)}
              className={
                richLayout
                  ? 'm-0 pt-2 text-[1.06rem] font-bold scroll-mt-4'
                  : compact
                    ? 'm-0 text-[0.84rem] font-bold'
                    : 'm-0 text-[0.94rem] font-bold'
              }
            >
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3
              id={allocateHeadingId(children)}
              className={
                richLayout
                  ? 'm-0 pt-1 text-[0.95rem] font-bold scroll-mt-4'
                  : compact
                    ? 'm-0 text-[0.82rem] font-semibold'
                    : 'm-0 text-[0.88rem] font-bold'
              }
            >
              {children}
            </h3>
          ),
          blockquote: ({ children }) => (
            <blockquote
              className={`m-0 border-l-2 border-brand-primary bg-bg-inset/60 rounded-r-[0.35rem] text-text-secondary ${
                compact ? 'pl-2.5 py-0.5' : 'pl-3 py-1'
              }`}
            >
              {children}
            </blockquote>
          ),
          hr: () => <hr className="border-0 border-t border-border-subtle my-3" />,
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="text-brand-primary underline underline-offset-2 hover:opacity-85 break-words [overflow-wrap:anywhere]"
            >
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div className="overflow-x-auto my-2 rounded-[0.42rem] border border-border-subtle">
              <table className="w-full border-collapse text-[0.82rem]">{children}</table>
            </div>
          ),
          thead: ({ children }) => <thead className="bg-bg-elevated">{children}</thead>,
          th: ({ children }) => (
            <th className="border-b border-border-subtle px-2.5 py-1.5 text-left font-semibold text-text-primary">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="border-b border-border-subtle px-2.5 py-1.5 text-text-secondary">
              {children}
            </td>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
