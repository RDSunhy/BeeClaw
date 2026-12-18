import { DiffModeEnum, DiffView } from '@git-diff-view/react';
import { AlertTriangle, ArrowDownUp, ExternalLink, FileCode } from 'lucide-react';
import type { DiffFileContentResponse, DiffSummaryResponse } from '@shared/domain';
import { Button } from '@renderer/components/ui/Button';
import { orderByDirection, type DrawerSortOrder } from '@renderer/utils/ux-helpers';

interface DiffViewerProps {
  summary: DiffSummaryResponse | null;
  selectedFile: string | null;
  fileContent: DiffFileContentResponse | null;
  diffMode: 'unified' | 'split';
  theme: 'dark' | 'light';
  sortOrder?: DrawerSortOrder;
  onToggleSortOrder?: () => void;
  onSelectFile: (filePath: string) => void;
  onChangeMode: (mode: 'unified' | 'split') => void;
  onOpenExternal?: () => void;
}

function inferLang(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'ts':
    case 'tsx':
      return 'typescript';
    case 'js':
    case 'jsx':
      return 'javascript';
    case 'json':
      return 'json';
    case 'css':
      return 'css';
    case 'md':
      return 'markdown';
    case 'sql':
      return 'sql';
    default:
      return 'plaintext';
  }
}

export function DiffViewer({
  summary,
  selectedFile,
  fileContent,
  diffMode,
  theme,
  sortOrder = 'asc',
  onToggleSortOrder,
  onSelectFile,
  onChangeMode,
  onOpenExternal,
}: DiffViewerProps) {
  if (!summary) {
    return (
      <div className="p-4 text-[0.84rem] text-text-muted">正在加载 Diff 摘要…</div>
    );
  }

  if (summary.files.length === 0) {
    return (
      <div className="p-4 rounded-[0.5rem] bg-bg-inset border border-border-subtle text-[0.84rem] text-text-secondary">
        当前工作区暂无代码文件改动（纯分析或无文件变更）。
      </div>
    );
  }

  const orderedFiles = orderByDirection(summary.files, sortOrder);

  return (
    <div className="flex flex-col gap-2.5 min-h-[20rem]">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="text-[0.8rem] text-text-secondary">
          基准 Commit：<span className="mono text-text-primary">{summary.baseCommitSha ?? 'HEAD'}</span>
          <span className="mx-2">·</span>
          <span className="text-status-success">+{summary.totalAdditions}</span>{' '}
          <span className="text-status-danger">-{summary.totalDeletions}</span> ·{' '}
          {summary.files.length} 个文件
        </div>
        <div className="flex items-center gap-1.5">
          {onToggleSortOrder ? (
            <button
              type="button"
              data-testid="drawer-sort-toggle-diff"
              onClick={onToggleSortOrder}
              title={
                sortOrder === 'desc'
                  ? '当前倒序展示，点击切回正序（偏好会自动记住）'
                  : '当前正序展示，点击切换为倒序（偏好会自动记住）'
              }
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[0.74rem] border cursor-pointer ${
                sortOrder === 'desc'
                  ? 'bg-brand-primary-tint border-brand-primary text-brand-primary font-semibold'
                  : 'bg-bg-inset border-border-subtle text-text-secondary hover:text-text-primary'
              }`}
            >
              <ArrowDownUp className="w-3 h-3" />
              <span>{sortOrder === 'desc' ? '倒序' : '正序'}</span>
            </button>
          ) : null}
          <Button
            size="sm"
            variant={diffMode === 'unified' ? 'primary' : 'ghost'}
            onClick={() => onChangeMode('unified')}
          >
            行内
          </Button>
          <Button
            size="sm"
            variant={diffMode === 'split' ? 'primary' : 'ghost'}
            onClick={() => onChangeMode('split')}
          >
            并排
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-[13rem_1fr] gap-2.5 min-h-[18rem]">
        <div className="rounded-[0.45rem] bg-bg-inset border border-border-subtle p-1.5 flex flex-col gap-1 overflow-y-auto max-h-[28rem]">
          {orderedFiles.map((file) => {
            const active = file.filePath === selectedFile;
            return (
              <button
                key={file.filePath}
                type="button"
                onClick={() => onSelectFile(file.filePath)}
                className={`w-full text-left px-2 py-1.5 rounded-[0.35rem] text-[0.78rem] flex items-center justify-between gap-1.5 cursor-pointer ${
                  active
                    ? 'bg-tint-primary text-brand-primary font-semibold'
                    : 'text-text-secondary hover:bg-bg-elevated hover:text-text-primary'
                }`}
              >
                <span className="flex items-center gap-1 min-w-0">
                  {file.hasViolation ? (
                    <AlertTriangle className="w-3.5 h-3.5 text-status-danger shrink-0" />
                  ) : (
                    <FileCode className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span className="truncate mono">{file.filePath}</span>
                </span>
                <span className="shrink-0 text-[0.7rem] text-text-muted">
                  +{file.additions}
                </span>
              </button>
            );
          })}
        </div>

        <div className="rounded-[0.45rem] bg-bg-inset border border-border-subtle overflow-auto max-h-[28rem] text-[0.8rem]">
          {!fileContent ? (
            <div className="p-4 text-text-muted">请选择左侧文件查看 Diff</div>
          ) : fileContent.truncated ? (
            <div className="p-4 flex flex-col gap-2 items-start">
              <div className="text-status-warning font-semibold">
                {fileContent.reason ?? '文件过大或为二进制文件，已截断展示'}
              </div>
              {onOpenExternal ? (
                <Button size="sm" variant="secondary" icon={<ExternalLink className="w-3.5 h-3.5" />} onClick={onOpenExternal}>
                  在外部编辑器查看完整文件
                </Button>
              ) : null}
            </div>
          ) : (
            <DiffView
              data={{
                oldFile: {
                  fileName: fileContent.filePath,
                  fileLang: inferLang(fileContent.filePath),
                  content: fileContent.oldText,
                },
                newFile: {
                  fileName: fileContent.filePath,
                  fileLang: inferLang(fileContent.filePath),
                  content: fileContent.newText,
                },
                hunks: [fileContent.unifiedDiff],
              }}
              diffViewMode={diffMode === 'split' ? DiffModeEnum.Split : DiffModeEnum.Unified}
              diffViewTheme={theme}
              diffViewHighlight
            />
          )}
        </div>
      </div>
    </div>
  );
}
