export interface FencedCodeBlock {
  index: number;
  lang: string;
  code: string;
}

export interface RenderHtmlTemplateOptions {
  theme?: 'light' | 'dark' | 'auto';
  subtitle?: string;
  highlightedCodeBlocks?: ReadonlyMap<number, string>;
  renderedMermaidBlocks?: ReadonlyMap<number, string>;
}

/**
 * Injects an idempotent capture-phase link interceptor for sandboxed `srcDoc` iframe previews.
 * In Electron/Chromium, `about:srcdoc` inherits the host base URL, so clicking `<a href="#id">`
 * navigates the iframe away from `srcdoc` into a blank page unless intercepted locally.
 */
export function enhanceHtmlForIframePreview(html: string): string {
  if (!html || html.includes('data-beeclaw-anchor-fix="1"')) {
    return html;
  }

  const guardScript = `<script data-beeclaw-anchor-fix="1">(function(){document.addEventListener('click',function(e){var target=e.target;while(target&&target!==document&&target.tagName!=='A'){target=target.parentNode;}if(!target||target.tagName!=='A')return;var rawHref=target.getAttribute('href');if(!rawHref)return;var href=rawHref.trim();if(!href||/^javascript:/i.test(href))return;if(href.charAt(0)==='#'){e.preventDefault();if(href==='#'){window.scrollTo({top:0,behavior:'smooth'});return;}var rawId=href.slice(1);var decodedId=rawId;try{decodedId=decodeURIComponent(rawId);}catch(_){}var el=document.getElementById(decodedId)||document.getElementById(rawId);if(!el){var named=document.getElementsByName(decodedId);if(named&&named.length>0)el=named[0];}if(!el&&decodedId!==rawId){var namedRaw=document.getElementsByName(rawId);if(namedRaw&&namedRaw.length>0)el=namedRaw[0];}if(el&&typeof el.scrollIntoView==='function'){el.scrollIntoView({behavior:'smooth',block:'start'});}return;}e.preventDefault();},true);})();</script>`;

  const bodyCloseIdx = html.search(/<\/body\s*>/i);
  if (bodyCloseIdx >= 0) {
    return `${html.slice(0, bodyCloseIdx)}${guardScript}${html.slice(bodyCloseIdx)}`;
  }

  const htmlCloseIdx = html.search(/<\/html\s*>/i);
  if (htmlCloseIdx >= 0) {
    return `${html.slice(0, htmlCloseIdx)}${guardScript}${html.slice(htmlCloseIdx)}`;
  }

  return `${html}${guardScript}`;
}

/** Detects legacy/explicit standalone raw HTML documents so they stay backward compatible. */
export function isRawHtmlDocument(content: string): boolean {
  return /^\s*(?:<!doctype\s+html\b|<html\b)/i.test(content);
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInlineMarkdown(raw: string): string {
  let text = escapeHtml(raw);
  text = text.replace(/`([^`]+)`/g, '<code>$1</code>');
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
    '<a href="$2" target="_blank" rel="noreferrer">$1</a>',
  );
  return text;
}

export function slugifyHeading(text: string): string {
  const cleaned = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || 'section';
}

/**
 * Extracts fenced code blocks in the exact iteration order used by `renderMarkdownToStandaloneHtml`,
 * allowing main or renderer callers to pre-render Shiki highlighting and Mermaid SVG diagrams.
 */
export function extractFencedBlocks(markdown: string): FencedCodeBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: FencedCodeBlock[] = [];
  let i = 0;
  let blockIndex = 0;

  while (i < lines.length) {
    const fenceMatch = /^```([^\s`]*)\s*$/.exec(lines[i]);
    if (fenceMatch) {
      const lang = (fenceMatch[1] || 'text').toLowerCase();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push({
        index: blockIndex,
        lang,
        code: codeLines.join('\n'),
      });
      blockIndex += 1;
      continue;
    }
    i += 1;
  }

  return blocks;
}

/** Converts Markdown into a self-contained single-file HTML report with TOC, theme support, and zero external CDN links. */
export function renderMarkdownToStandaloneHtml(
  title: string,
  markdown: string,
  options: RenderHtmlTemplateOptions = {},
): string {
  const {
    theme = 'auto',
    subtitle,
    highlightedCodeBlocks,
    renderedMermaidBlocks,
  } = options;

  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const tocItems: Array<{ level: number; id: string; text: string }> = [];
  const slugCount = new Map<string, number>();
  const bodyChunks: string[] = [];

  let i = 0;
  let blockIndex = 0;
  let inList: 'ul' | 'ol' | null = null;
  const closeList = () => {
    if (inList) {
      bodyChunks.push(`</${inList}>`);
      inList = null;
    }
  };

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fenceMatch = /^```([^\s`]*)\s*$/.exec(line);
    if (fenceMatch) {
      closeList();
      const lang = (fenceMatch[1] || 'text').toLowerCase();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      const codeText = codeLines.join('\n');
      const currentBlockIdx = blockIndex;
      blockIndex += 1;

      if (lang === 'mermaid' && renderedMermaidBlocks?.has(currentBlockIdx)) {
        bodyChunks.push(
          `<div class="mermaid-diagram"><div class="code-lang">mermaid</div>${renderedMermaidBlocks.get(currentBlockIdx)}</div>`,
        );
      } else if (highlightedCodeBlocks?.has(currentBlockIdx)) {
        bodyChunks.push(
          `<div class="code-card"><div class="code-lang">${escapeHtml(lang)}</div>${highlightedCodeBlocks.get(currentBlockIdx)}</div>`,
        );
      } else {
        bodyChunks.push(
          `<pre><div class="code-lang">${escapeHtml(lang)}</div><code>${escapeHtml(codeText)}</code></pre>`,
        );
      }
      continue;
    }

    // Headings H1-H4
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      closeList();
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      const baseSlug = slugifyHeading(text);
      const count = (slugCount.get(baseSlug) ?? 0) + 1;
      slugCount.set(baseSlug, count);
      const id = count === 1 ? baseSlug : `${baseSlug}-${count}`;
      if (level <= 3) {
        tocItems.push({ level, id, text });
      }
      bodyChunks.push(`<h${level} id="${id}">${formatInlineMarkdown(text)}</h${level}>`);
      i += 1;
      continue;
    }

    // Markdown table
    if (
      line.trim().startsWith('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:|-]+\|/.test(lines[i + 1])
    ) {
      closeList();
      const headerCells = line
        .trim()
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((c) => c.trim());
      i += 2;
      const rowsHtml: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const cells = lines[i]
          .trim()
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => c.trim());
        rowsHtml.push(`<tr>${cells.map((c) => `<td>${formatInlineMarkdown(c)}</td>`).join('')}</tr>`);
        i += 1;
      }
      bodyChunks.push(
        `<table><thead><tr>${headerCells.map((c) => `<th>${formatInlineMarkdown(c)}</th>`).join('')}</tr></thead><tbody>${rowsHtml.join('')}</tbody></table>`,
      );
      continue;
    }

    // Blockquote
    if (line.trim().startsWith('>')) {
      closeList();
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      bodyChunks.push(
        `<blockquote>${quoteLines.map(formatInlineMarkdown).join('<br />')}</blockquote>`,
      );
      continue;
    }

    // Lists
    const ulMatch = /^\s*[-*+]\s+(.+)$/.exec(line);
    if (ulMatch) {
      if (inList !== 'ul') {
        closeList();
        inList = 'ul';
        bodyChunks.push('<ul>');
      }
      const itemText = ulMatch[1];
      const checkboxMatch = /^\[( |x|X)\]\s+(.+)$/.exec(itemText);
      if (checkboxMatch) {
        const checked = checkboxMatch[1].toLowerCase() === 'x';
        bodyChunks.push(
          `<li class="task-item"><input type="checkbox" disabled ${checked ? 'checked' : ''} /> <span>${formatInlineMarkdown(checkboxMatch[2])}</span></li>`,
        );
      } else {
        bodyChunks.push(`<li>${formatInlineMarkdown(itemText)}</li>`);
      }
      i += 1;
      continue;
    }

    const olMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (olMatch) {
      if (inList !== 'ol') {
        closeList();
        inList = 'ol';
        bodyChunks.push('<ol>');
      }
      bodyChunks.push(`<li>${formatInlineMarkdown(olMatch[1])}</li>`);
      i += 1;
      continue;
    }

    if (!line.trim()) {
      closeList();
      i += 1;
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      closeList();
      bodyChunks.push('<hr />');
      i += 1;
      continue;
    }

    closeList();
    bodyChunks.push(`<p>${formatInlineMarkdown(line)}</p>`);
    i += 1;
  }
  closeList();

  const htmlThemeAttr =
    theme === 'light' || theme === 'dark' ? ` data-theme="${theme}"` : '';

  const tocHtml =
    tocItems.length > 0
      ? `<aside class="toc"><div class="toc-title">目录</div><nav>${tocItems
          .map(
            (item) =>
              `<a class="toc-link level-${item.level}" href="#${item.id}">${escapeHtml(item.text)}</a>`,
          )
          .join('')}</nav></aside>`
      : '';

  const headerHtml = subtitle
    ? `<header class="report-header"><div class="report-title">${escapeHtml(title)}</div><div class="report-subtitle">${escapeHtml(subtitle)}</div></header>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN"${htmlThemeAttr}>
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(title)}</title>
<style>
  :root {
    color-scheme: light;
    --bg: #ffffff;
    --surface: #f7f8fa;
    --text: #181a1f;
    --muted: #5f6673;
    --border: #e1e4ea;
    --accent: #2563eb;
    --code-bg: #f1f3f7;
    --shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
  }
  html[data-theme="dark"] {
    color-scheme: dark;
    --bg: #111318;
    --surface: #181b22;
    --text: #eef1f6;
    --muted: #98a2b3;
    --border: #2b303b;
    --accent: #60a5fa;
    --code-bg: #1e222b;
    --shadow: 0 1px 2px rgba(0, 0, 0, 0.35);
  }
  @media (prefers-color-scheme: dark) {
    html:not([data-theme="light"]) {
      color-scheme: dark;
      --bg: #111318;
      --surface: #181b22;
      --text: #eef1f6;
      --muted: #98a2b3;
      --border: #2b303b;
      --accent: #60a5fa;
      --code-bg: #1e222b;
      --shadow: 0 1px 2px rgba(0, 0, 0, 0.35);
    }
    html:not([data-theme="light"]) .shiki,
    html:not([data-theme="light"]) .shiki span {
      color: var(--shiki-dark) !important;
      background-color: transparent !important;
    }
  }
  html[data-theme="dark"] .shiki,
  html[data-theme="dark"] .shiki span {
    color: var(--shiki-dark) !important;
    background-color: transparent !important;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", sans-serif; background: var(--bg); color: var(--text); line-height: 1.68; }
  .layout { max-width: 1200px; margin: 0 auto; display: flex; gap: 2rem; padding: 2rem 1.5rem 3rem; align-items: flex-start; }
  .toc { width: 240px; flex-shrink: 0; position: sticky; top: 1.5rem; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 1rem; max-height: 85vh; overflow-y: auto; box-shadow: var(--shadow); }
  .toc-title { font-size: 0.76rem; font-weight: 700; color: var(--muted); letter-spacing: 0.04em; text-transform: uppercase; margin-bottom: 0.65rem; }
  .toc-link { display: block; text-decoration: none; color: var(--muted); font-size: 0.84rem; padding: 0.25rem 0.45rem; border-radius: 6px; transition: background 120ms ease, color 120ms ease; }
  .toc-link:hover { color: var(--text); background: var(--code-bg); }
  .toc-link.level-2 { padding-left: 0.9rem; }
  .toc-link.level-3 { padding-left: 1.4rem; font-size: 0.8rem; }
  main { flex: 1; min-width: 0; }
  .report-header { margin-bottom: 1.5rem; padding-bottom: 1rem; border-bottom: 1px solid var(--border); }
  .report-title { font-size: 1.4rem; font-weight: 700; color: var(--text); }
  .report-subtitle { font-size: 0.85rem; color: var(--muted); margin-top: 0.25rem; }
  h1, h2, h3, h4 { margin: 1.45em 0 0.55em; line-height: 1.32; color: var(--text); }
  h1 { font-size: 1.55rem; padding-bottom: 0.35rem; border-bottom: 1px solid var(--border); }
  h2 { font-size: 1.24rem; }
  h3 { font-size: 1.05rem; }
  h1:first-child { margin-top: 0; }
  p { margin: 0.65rem 0; }
  ul, ol { margin: 0.6rem 0; padding-left: 1.45rem; }
  li { margin: 0.28rem 0; }
  hr { border: 0; border-top: 1px solid var(--border); margin: 1.5rem 0; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  blockquote { margin: 1rem 0; padding: 0.7rem 1rem; border-left: 3px solid var(--accent); background: var(--surface); color: var(--muted); border-radius: 0 8px 8px 0; }
  pre, .code-card, .mermaid-diagram { background: var(--code-bg); border: 1px solid var(--border); border-radius: 10px; padding: 0.85rem 1rem; overflow-x: auto; font-size: 0.84rem; margin: 1rem 0; box-shadow: var(--shadow); }
  .code-card pre.shiki { margin: 0; padding: 0; border: 0; background: transparent !important; box-shadow: none; }
  .mermaid-diagram { background: var(--surface); }
  .mermaid-diagram svg { max-width: 100%; height: auto; display: block; margin: 0.5rem auto 0; }
  .code-lang { font-size: 0.7rem; color: var(--muted); margin-bottom: 0.45rem; text-transform: uppercase; letter-spacing: 0.04em; font-weight: 600; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.88em; background: var(--code-bg); padding: 0.12em 0.35em; border-radius: 4px; }
  pre code, .code-card code { background: none; padding: 0; }
  table { width: 100%; border-collapse: collapse; margin: 1rem 0; font-size: 0.89rem; border-radius: 8px; overflow: hidden; }
  th, td { border: 1px solid var(--border); padding: 0.55rem 0.75rem; text-align: left; }
  th { background: var(--surface); font-weight: 600; }
  tr:nth-child(even) td { background: var(--surface); }
  .task-item { list-style: none; margin-left: -1.1rem; display: flex; align-items: flex-start; gap: 0.45rem; }
  @media (max-width: 820px) { .layout { flex-direction: column; } .toc { width: 100%; position: static; } }
</style>
</head>
<body>
  <div class="layout">
    ${tocHtml}
    <main>${headerHtml}${bodyChunks.join('\n')}</main>
  </div>
</body>
</html>`;
}
