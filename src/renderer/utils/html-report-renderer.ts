import {
  extractFencedBlocks,
  isRawHtmlDocument,
  renderMarkdownToStandaloneHtml,
} from '@shared/html-template';

export interface BuildLiveHtmlReportParams {
  title: string;
  markdown: string;
  theme: 'light' | 'dark';
  subtitle?: string;
}

/**
 * Wraps Markdown into a themed standalone HTML report with Shiki code highlighting
 * and Mermaid SVG diagrams. Legacy/explicit raw HTML documents are returned verbatim.
 */
export async function buildLiveHtmlReport(params: BuildLiveHtmlReportParams): Promise<string> {
  const { title, markdown, theme, subtitle } = params;
  if (isRawHtmlDocument(markdown)) {
    return markdown;
  }

  const blocks = extractFencedBlocks(markdown);
  const highlightedCodeBlocks = new Map<number, string>();
  const renderedMermaidBlocks = new Map<number, string>();

  const mermaidBlocks = blocks.filter((b) => b.lang === 'mermaid' && b.code.trim().length > 0);
  const codeBlocks = blocks.filter((b) => b.lang !== 'mermaid' && b.code.trim().length > 0);

  if (codeBlocks.length > 0) {
    try {
      const shiki = await import('shiki');
      for (const block of codeBlocks) {
        try {
          const html = await shiki.codeToHtml(block.code, {
            lang: block.lang || 'text',
            themes: {
              light: 'github-light',
              dark: 'github-dark',
            },
            defaultColor: theme,
          });
          highlightedCodeBlocks.set(block.index, html);
        } catch {
          // Unknown language gracefully falls back to plain <pre><code>
        }
      }
    } catch {
      // Shiki unavailable gracefully falls back to plain <pre><code>
    }
  }

  if (mermaidBlocks.length > 0) {
    try {
      const mod = await import('mermaid');
      const mermaid = mod.default;
      mermaid.initialize({
        startOnLoad: false,
        theme: theme === 'light' ? 'default' : 'dark',
        securityLevel: 'strict',
      });
      for (const block of mermaidBlocks) {
        try {
          const uniqueId = `html_report_mermaid_${block.index}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const result = await mermaid.render(uniqueId, block.code);
          renderedMermaidBlocks.set(block.index, result.svg);
        } catch {
          // Invalid mermaid syntax falls back to plain code block
        }
      }
    } catch {
      // Mermaid unavailable falls back to plain code block
    }
  }

  return renderMarkdownToStandaloneHtml(title, markdown, {
    theme,
    subtitle,
    highlightedCodeBlocks,
    renderedMermaidBlocks,
  });
}
