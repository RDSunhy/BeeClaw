import fs from 'node:fs';
import path from 'node:path';
import { formatRoleWithAssignee } from '@shared/constants';
import type { DeliverableFormat } from '@shared/domain';
import {
  extractFencedBlocks,
  isRawHtmlDocument,
  renderMarkdownToStandaloneHtml,
  slugifyHeading,
  type RenderHtmlTemplateOptions,
} from '@shared/html-template';
import type { StageReportSnapshot } from './handoff-context';

export { isRawHtmlDocument, renderMarkdownToStandaloneHtml, slugifyHeading };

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

/**
 * Wraps Markdown into a standalone single-file HTML report using Shiki dual-theme
 * syntax highlighting (gracefully falling back to plain escaped code blocks on errors).
 */
export async function renderMarkdownToStandaloneHtmlWithShiki(
  title: string,
  markdown: string,
  options: Omit<RenderHtmlTemplateOptions, 'highlightedCodeBlocks'> = {},
): Promise<string> {
  if (isRawHtmlDocument(markdown)) {
    return markdown;
  }

  const blocks = extractFencedBlocks(markdown);
  const codeBlocks = blocks.filter((b) => b.lang !== 'mermaid' && b.code.trim().length > 0);
  const highlightedCodeBlocks = new Map<number, string>();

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
            defaultColor: 'light',
          });
          highlightedCodeBlocks.set(block.index, html);
        } catch {
          // Unknown language or highlight failure gracefully falls back to plain <pre><code>
        }
      }
    } catch {
      // Shiki unavailable in restricted runtime gracefully falls back to plain <pre><code>
    }
  }

  return renderMarkdownToStandaloneHtml(title, markdown, {
    ...options,
    highlightedCodeBlocks,
  });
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

/**
 * Manages stage deliverable Markdown & handoff files outside Git worktrees so read-only roles never dirty diffs.
 * Content and styling are decoupled: Markdown is always persisted as `.md` even when the role prefers HTML report view,
 * while legacy/explicit standalone raw HTML payloads are still preserved verbatim as `.html`.
 */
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
    const trimmed = params.content.trim();
    const isLegacyRawHtml = isRawHtmlDocument(trimmed);

    if (isLegacyRawHtml) {
      const filePath = path.join(reqDir, `${seq}-${safeTitle}.html`);
      fs.writeFileSync(filePath, trimmed, 'utf8');
      return filePath;
    }

    const filePath = path.join(reqDir, `${seq}-${safeTitle}.md`);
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

    if (trimmed && trimmed !== params.summary.trim()) {
      metaLines.push('## 详细交付文档', '', trimmed, '');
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
