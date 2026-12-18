import fs from 'node:fs';
import path from 'node:path';
import { formatRoleWithAssignee } from '@shared/constants';
import type { DeliverableFormat } from '@shared/domain';
import type { StageReportSnapshot } from './handoff-context';

export interface InferDocumentTitleParams {
  roleId: string;
  roleName: string;
  isRevision?: boolean;
}

export function inferDefaultDocumentTitle(params: InferDocumentTitleParams): string {
  const { roleId, roleName, isRevision = false } = params;
  const trimmedRole = roleName.trim();
  if (roleId === 'role-analyst' || trimmedRole.includes('需求')) {
    return '需求分析文档';
  }
  if (roleId === 'role-ui' || trimmedRole.includes('UI') || trimmedRole.includes('设计')) {
    return 'UI设计规格文档';
  }
  if (roleId === 'role-architect' || trimmedRole.includes('架构')) {
    return isRevision ? '修改方案文档' : '技术方案文档';
  }
  if (roleId === 'role-dev' || trimmedRole.includes('开发')) {
    return '开发实现与自测记录';
  }
  if (roleId === 'role-review' || trimmedRole.includes('审核') || trimmedRole.includes('审查')) {
    return '代码审查报告';
  }
  return `${trimmedRole || '阶段'}交付文档`;
}

function sanitizeFileSegment(raw: string): string {
  const withoutControls = Array.from(raw.trim())
    .map((ch) => (ch.charCodeAt(0) < 32 ? '-' : ch))
    .join('');
  const cleaned = withoutControls
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned.slice(0, 64) || 'stage-document';
}

function escapeHtml(raw: string): string {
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

/** Converts Markdown into a self-contained single-file HTML document with TOC and zero external CDN links. */
export function renderMarkdownToStandaloneHtml(title: string, markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const tocItems: Array<{ level: number; id: string; text: string }> = [];
  const slugCount = new Map<string, number>();
  const bodyChunks: string[] = [];

  let i = 0;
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
      const lang = fenceMatch[1] || 'text';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      bodyChunks.push(
        `<pre><div class="code-lang">${escapeHtml(lang)}</div><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`,
      );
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
    if (line.trim().startsWith('|') && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|/.test(lines[i + 1])) {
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
      bodyChunks.push(`<blockquote>${quoteLines.map(formatInlineMarkdown).join('<br />')}</blockquote>`);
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

  const tocHtml =
    tocItems.length > 0
      ? `<aside class="toc"><div class="toc-title">目录</div><nav>${tocItems
          .map(
            (item) =>
              `<a class="toc-link level-${item.level}" href="#${item.id}">${escapeHtml(item.text)}</a>`,
          )
          .join('')}</nav></aside>`
      : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #ffffff; --surface: #f7f8fa; --text: #181a1f; --muted: #5f6673; --border: #e1e4ea; --accent: #2563eb; --code-bg: #f1f3f7; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #111318; --surface: #181b22; --text: #eef1f6; --muted: #98a2b3; --border: #2b303b; --accent: #60a5fa; --code-bg: #1e222b; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.65; }
  .layout { max-width: 1200px; margin: 0 auto; display: flex; gap: 2rem; padding: 2rem 1.5rem; align-items: flex-start; }
  .toc { width: 240px; flex-shrink: 0; position: sticky; top: 1.5rem; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 1rem; max-height: 85vh; overflow-y: auto; }
  .toc-title { font-size: 0.78rem; font-weight: 700; color: var(--muted); text-transform: uppercase; margin-bottom: 0.6rem; }
  .toc-link { display: block; text-decoration: none; color: var(--muted); font-size: 0.85rem; padding: 0.22rem 0.4rem; border-radius: 6px; }
  .toc-link:hover { color: var(--text); background: var(--code-bg); }
  .toc-link.level-2 { padding-left: 0.9rem; }
  .toc-link.level-3 { padding-left: 1.4rem; font-size: 0.8rem; }
  main { flex: 1; min-width: 0; }
  h1, h2, h3, h4 { margin: 1.4em 0 0.55em; line-height: 1.3; }
  h1:first-child { margin-top: 0; }
  blockquote { margin: 1rem 0; padding: 0.7rem 1rem; border-left: 3px solid var(--accent); background: var(--surface); color: var(--muted); border-radius: 0 8px 8px 0; }
  pre { background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; padding: 0.85rem 1rem; overflow-x: auto; font-size: 0.85rem; }
  .code-lang { font-size: 0.72rem; color: var(--muted); margin-bottom: 0.4rem; text-transform: uppercase; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.88em; background: var(--code-bg); padding: 0.12em 0.35em; border-radius: 4px; }
  pre code { background: none; padding: 0; }
  table { width: 100%; border-collapse: collapse; margin: 1rem 0; font-size: 0.9rem; }
  th, td { border: 1px solid var(--border); padding: 0.5rem 0.7rem; text-align: left; }
  th { background: var(--surface); font-weight: 600; }
  tr:nth-child(even) td { background: var(--surface); }
  .task-item { list-style: none; margin-left: -1.1rem; }
  @media (max-width: 820px) { .layout { flex-direction: column; } .toc { width: 100%; position: static; } }
</style>
</head>
<body>
  <div class="layout">
    ${tocHtml}
    <main>${bodyChunks.join('\n')}</main>
  </div>
</body>
</html>`;
}

export interface WriteStageDocumentParams {
  requirementId: number;
  requirementTitle: string;
  stageId: string;
  stageIndex: number;
  roleName: string;
  assignee: string;
  documentTitle: string;
  summary: string;
  content: string;
  filesTouched: string[];
  testsPassed: boolean | null;
  format?: DeliverableFormat;
}

/** Manages stage deliverable Markdown/HTML & handoff files outside Git worktrees so read-only roles never dirty diffs. */
export class StageDocumentStore {
  constructor(private readonly artifactsRootDir: string) {}

  getArtifactsRootDir(): string {
    return path.resolve(this.artifactsRootDir);
  }

  isInsideArtifactsDir(targetPath: string): boolean {
    if (!targetPath) return false;
    const root = path.resolve(this.artifactsRootDir);
    const resolved = path.resolve(targetPath);
    const rel = path.relative(root, resolved);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  writeStageDocument(params: WriteStageDocumentParams): string {
    const reqDir = path.join(this.artifactsRootDir, `req-${params.requirementId}`);
    fs.mkdirSync(reqDir, { recursive: true });

    const seq = String(params.stageIndex + 1).padStart(2, '0');
    const safeTitle = sanitizeFileSegment(params.documentTitle);
    const isHtml = params.format === 'html';
    const fileName = `${seq}-${safeTitle}.${isHtml ? 'html' : 'md'}`;
    const filePath = path.join(reqDir, fileName);

    if (isHtml) {
      const trimmed = params.content.trim();
      const hasFullHtml = /<!doctype\s+html|<html[\s>]/i.test(trimmed);
      const htmlContent = hasFullHtml
        ? trimmed
        : renderMarkdownToStandaloneHtml(params.documentTitle, trimmed || params.summary);
      fs.writeFileSync(filePath, htmlContent, 'utf8');
      return filePath;
    }

    const roleLabel = formatRoleWithAssignee(params.roleName, params.assignee);
    const metaLines = [
      `# ${params.documentTitle}`,
      '',
      `- **需求**：#${params.requirementId} ${params.requirementTitle}`,
      `- **阶段**：阶段 ${params.stageIndex + 1} (${params.stageId})`,
      `- **角色**：${roleLabel}`,
      ...(params.testsPassed !== null
        ? [`- **检查状态**：${params.testsPassed ? '通过' : '未通过'}`]
        : []),
      ...(params.filesTouched.length > 0
        ? [`- **涉及文件**：${params.filesTouched.map((f) => `\`${f}\``).join(', ')}`]
        : []),
      '',
      '## 阶段摘要',
      '',
      params.summary.trim() || '（无摘要）',
      '',
    ];

    const body = params.content.trim();
    if (body && body !== params.summary.trim()) {
      metaLines.push('## 详细交付文档', '', body, '');
    }

    fs.writeFileSync(filePath, metaLines.join('\n'), 'utf8');
    return filePath;
  }

  writeHandoffDocument(params: {
    requirementId: number;
    stageId: string;
    stageIndex: number;
    markdown: string;
  }): string {
    const reqDir = path.join(this.artifactsRootDir, `req-${params.requirementId}`);
    fs.mkdirSync(reqDir, { recursive: true });
    const seq = String(params.stageIndex + 1).padStart(2, '0');
    const filePath = path.join(reqDir, `handoff-${seq}-${params.stageId}.md`);
    fs.writeFileSync(filePath, params.markdown, 'utf8');
    return filePath;
  }

  readHandoffDocument(params: {
    requirementId: number;
    stageId: string;
    stageIndex: number;
  }): string | null {
    const seq = String(params.stageIndex + 1).padStart(2, '0');
    const filePath = path.join(
      this.artifactsRootDir,
      `req-${params.requirementId}`,
      `handoff-${seq}-${params.stageId}.md`,
    );
    return this.readDocumentFile(filePath);
  }

  readDocumentFile(filePath: string): string | null {
    if (!filePath || !fs.existsSync(filePath)) {
      return null;
    }
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
  }
}

export function resolveReportBodyContent(
  report: StageReportSnapshot | undefined,
  fallbackOutputSummary: string,
): string {
  const notes = report?.notes?.trim() ?? '';
  if (notes) return notes;
  const summary = report?.summary?.trim() || fallbackOutputSummary.trim();
  return summary;
}
