import * as RadixDialog from '@radix-ui/react-dialog';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Globe,
  ListTree,
  Maximize2,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
  X,
} from 'lucide-react';
import { formatRoleWithAssignee } from '@shared/constants';
import {
  enhanceHtmlForIframePreview,
  isRawHtmlDocument,
  renderMarkdownToStandaloneHtml,
} from '@shared/html-template';
import { buildLiveHtmlReport } from '@renderer/utils/html-report-renderer';
import { extractMarkdownToc } from '@renderer/utils/markdown-toc';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { Button } from '@renderer/components/ui/Button';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';

interface LoadedDocumentState {
  title: string;
  format: 'md' | 'html';
  content: string;
  roleName: string;
  assignee: string;
  summary?: string;
  filesTouched?: string[];
  testsPassed?: boolean | null;
  updatedAt?: string;
}

/** V11-04: Wide rich document viewer supporting TOC + Mermaid Markdown and sandboxed HTML previews. */
export function DocumentViewerModal() {
  const modal = useOverlayStore((s) => s.documentViewerModal);
  const closeModal = useOverlayStore((s) => s.closeDocumentViewerModal);
  const pushToast = useOverlayStore((s) => s.pushToast);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [docData, setDocData] = useState<LoadedDocumentState | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [tocOpen, setTocOpen] = useState(true);
  const [htmlMode, setHtmlMode] = useState<'preview' | 'source'>('preview');
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState<'md' | 'html' | null>(null);
  const [appTheme, setAppTheme] = useState<'light' | 'dark'>(() =>
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light'
      ? 'light'
      : 'dark',
  );
  const [renderedHtmlDoc, setRenderedHtmlDoc] = useState<string>('');
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const sync = () => {
      setAppTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!modal) {
      setDocData(null);
      setError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    setHtmlMode('preview');

    const load = async () => {
      if (modal.source === 'handoff') {
        const res = await window.beeclaw.getHandoffDocument({
          projectId: modal.projectId,
          sessionId: modal.sessionId,
          reqId: modal.reqId,
          stageId: modal.stageId,
        });
        if (cancelled) return;
        if (!res.ok) {
          setError(res.error.message);
          setLoading(false);
          return;
        }
        setDocData({
          title: res.data.title || modal.title,
          format: 'md',
          content: res.data.markdown,
          roleName: res.data.roleName,
          assignee: res.data.assignee,
          updatedAt: res.data.generatedAt,
        });
        setLoading(false);
        return;
      }

      const res = await window.beeclaw.getRequirementDetail({
        projectId: modal.projectId,
        sessionId: modal.sessionId,
        reqId: modal.reqId,
      });
      if (cancelled) return;
      if (!res.ok) {
        setError(res.error.message);
        setLoading(false);
        return;
      }
      const found = res.data.documents?.find((d) => d.stageId === modal.stageId);
      const stage = res.data.stages.find((s) => s.id === modal.stageId);
      if (!found && !stage) {
        setError('未找到该阶段的交付文档内容');
        setLoading(false);
        return;
      }
      const fallbackContent = stage?.outputSummary || '';
      setDocData({
        title: found?.documentTitle || modal.title,
        format: found?.format ?? modal.format ?? 'md',
        content: found?.content || found?.summary || fallbackContent || '（暂无文档正文）',
        roleName: found?.roleName ?? stage?.roleSnapshot.roleName ?? '阶段',
        assignee: found?.assignee ?? stage?.roleSnapshot.assignee ?? '',
        summary: found?.summary,
        filesTouched: found?.filesTouched,
        testsPassed: found?.testsPassed ?? null,
        updatedAt: found?.updatedAt ?? stage?.endedAt ?? stage?.createdAt,
      });
      setLoading(false);
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [modal]);

  const isLegacyRawHtml = Boolean(docData && isRawHtmlDocument(docData.content));
  const isHtmlView = Boolean(docData && (docData.format === 'html' || isLegacyRawHtml));

  useEffect(() => {
    if (!docData || !isHtmlView) {
      setRenderedHtmlDoc('');
      return;
    }
    if (isLegacyRawHtml) {
      setRenderedHtmlDoc(docData.content);
      return;
    }
    const subtitle = formatRoleWithAssignee(docData.roleName, docData.assignee);
    // Immediate synchronous shell so iframe never flashes blank
    setRenderedHtmlDoc(
      renderMarkdownToStandaloneHtml(docData.title, docData.content, {
        theme: appTheme,
        subtitle,
      }),
    );
    let cancelled = false;
    void buildLiveHtmlReport({
      title: docData.title,
      markdown: docData.content,
      theme: appTheme,
      subtitle,
    }).then((html) => {
      if (!cancelled) {
        setRenderedHtmlDoc(html);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [docData, isHtmlView, isLegacyRawHtml, appTheme]);

  const tocItems = useMemo(() => {
    if (!docData || isHtmlView) return [];
    return extractMarkdownToc(docData.content);
  }, [docData, isHtmlView]);

  const iframeSrcDoc = useMemo(() => {
    if (!docData || !isHtmlView) return '';
    return enhanceHtmlForIframePreview(renderedHtmlDoc || docData.content);
  }, [docData, isHtmlView, renderedHtmlDoc]);

  if (!modal) return null;

  async function handleCopy() {
    if (!docData?.content) return;
    await navigator.clipboard?.writeText(docData.content);
    setCopied(true);
    pushToast('info', `已复制《${docData.title}》`);
    setTimeout(() => setCopied(false), 1500);
  }

  async function handleExport(exportFormat: 'md' | 'html') {
    if (!modal) return;
    setExporting(exportFormat);
    try {
      const res = await window.beeclaw.exportDocument({
        projectId: modal.projectId,
        sessionId: modal.sessionId,
        reqId: modal.reqId,
        stageId: modal.stageId,
        source: modal.source,
        exportFormat,
      });
      if (!res.ok) {
        pushToast('danger', res.error.message);
        return;
      }
      if (res.data.savedPath) {
        pushToast('success', `已导出文档：${res.data.savedPath}`);
      }
    } finally {
      setExporting(null);
    }
  }

  async function handleOpenInBrowser() {
    if (!modal) return;
    const res = await window.beeclaw.openDocumentInBrowser({
      projectId: modal.projectId,
      sessionId: modal.sessionId,
      reqId: modal.reqId,
      stageId: modal.stageId,
    });
    if (!res.ok) {
      pushToast('danger', res.error.message);
    }
  }

  function handleJumpToHeading(id: string) {
    const container = bodyScrollRef.current;
    if (!container) return;
    const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
    const target = container.querySelector<HTMLElement>(`#${escaped}`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  return (
    <RadixDialog.Root open={Boolean(modal)} onOpenChange={(open) => !open && closeModal()}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[1px]" />
        <RadixDialog.Content
          data-testid="document-viewer-modal"
          onEscapeKeyDown={(e) => {
            e.preventDefault();
            closeModal();
          }}
          className={`fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2 rounded-[0.875rem] bg-bg-surface border border-border-strong shadow-[var(--shadow-modal)] flex flex-col overflow-hidden focus:outline-none transition-all duration-150 ${
            fullscreen ? 'w-[96vw] max-w-none h-[94vh]' : 'w-[86vw] max-w-[75rem] h-[86vh]'
          }`}
        >
          {/* Sticky Header */}
          <header className="shrink-0 px-4 py-3 border-b border-border-subtle bg-bg-sidebar flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <FileText className="w-4 h-4 text-brand-primary shrink-0" />
              <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                  <RadixDialog.Title className="text-[0.98rem] font-bold text-text-primary m-0 truncate">
                    #{modal.reqId} · {docData?.title ?? modal.title}
                  </RadixDialog.Title>
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded-full text-[0.7rem] font-semibold border whitespace-nowrap shrink-0 ${
                      docData?.format === 'html' || modal.format === 'html'
                        ? 'bg-tint-warning text-status-warning border-status-warning/40'
                        : 'bg-tint-info text-status-info border-status-info/40'
                    }`}
                  >
                    {docData?.format === 'html' || modal.format === 'html' ? 'HTML' : 'Markdown'}
                  </span>
                  {docData ? (
                    <RoleBadge roleName={docData.roleName} assignee={docData.assignee} />
                  ) : null}
                </div>
                <RadixDialog.Description className="text-[0.74rem] text-text-muted m-0 truncate">
                  {modal.source === 'handoff'
                    ? '阶段启动交接文档与上下文简报'
                    : isLegacyRawHtml
                      ? '历史原生单文件 HTML 交付成果（已在受限沙箱 preview 中运行）'
                      : isHtmlView
                        ? 'Markdown 驱动 HTML 报告（前端统一模板渲染，支持目录/代码高亮/Mermaid）'
                        : '结构化 Markdown 交付文档'}
                </RadixDialog.Description>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
              {docData?.format === 'md' && tocItems.length > 0 ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={
                    tocOpen ? (
                      <PanelLeftClose className="w-3.5 h-3.5" />
                    ) : (
                      <PanelLeftOpen className="w-3.5 h-3.5" />
                    )
                  }
                  onClick={() => setTocOpen((v) => !v)}
                >
                  {tocOpen ? '收起目录' : '目录'}
                </Button>
              ) : null}

              {docData?.format === 'html' ? (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Code2 className="w-3.5 h-3.5" />}
                  onClick={() => setHtmlMode((m) => (m === 'preview' ? 'source' : 'preview'))}
                >
                  {htmlMode === 'preview' ? '查看源码' : '实时预览'}
                </Button>
              ) : null}

              <Button
                size="sm"
                variant="secondary"
                icon={copied ? <Check className="w-3.5 h-3.5 text-status-success" /> : <Copy className="w-3.5 h-3.5" />}
                disabled={!docData?.content}
                onClick={() => void handleCopy()}
              >
                {copied ? '已复制' : '复制全文'}
              </Button>

              <Button
                size="sm"
                variant="secondary"
                icon={<Download className="w-3.5 h-3.5" />}
                loading={exporting === 'md'}
                disabled={!docData || exporting !== null}
                onClick={() => void handleExport('md')}
              >
                导出 .md
              </Button>

              <Button
                size="sm"
                variant="secondary"
                icon={<Download className="w-3.5 h-3.5" />}
                loading={exporting === 'html'}
                disabled={!docData || exporting !== null}
                onClick={() => void handleExport('html')}
              >
                导出 .html
              </Button>

              {modal.source === 'deliverable' ? (
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="doc-viewer-open-browser"
                  icon={<Globe className="w-3.5 h-3.5" />}
                  disabled={!docData}
                  onClick={() => void handleOpenInBrowser()}
                >
                  浏览器打开
                </Button>
              ) : null}

              <Button
                size="sm"
                variant="ghost"
                aria-label={fullscreen ? '退出全屏' : '全屏预览'}
                icon={
                  fullscreen ? (
                    <Minimize2 className="w-3.5 h-3.5" />
                  ) : (
                    <Maximize2 className="w-3.5 h-3.5" />
                  )
                }
                onClick={() => setFullscreen((v) => !v)}
              >
                {fullscreen ? '标准' : '全屏'}
              </Button>

              <RadixDialog.Close asChild>
                <button
                  type="button"
                  aria-label="关闭文档阅读器"
                  className="p-1.5 rounded-[0.35rem] text-text-muted hover:text-text-primary hover:bg-bg-surface cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </RadixDialog.Close>
            </div>
          </header>

          {/* Body */}
          <div className="flex-1 min-h-0 flex overflow-hidden">
            {loading ? (
              <div className="flex-1 flex items-center justify-center text-[0.86rem] text-text-muted">
                正在加载文档内容…
              </div>
            ) : error ? (
              <div className="flex-1 flex items-center justify-center p-6">
                <div className="rounded-[0.6rem] bg-tint-danger border border-status-danger/40 px-4 py-3 text-[0.84rem] text-status-danger">
                  {error}
                </div>
              </div>
            ) : isHtmlView && docData ? (
              htmlMode === 'preview' ? (
                <div className="flex-1 min-h-0 p-3 bg-bg-inset">
                  <iframe
                    data-testid="doc-viewer-html-iframe"
                    title={docData.title}
                    sandbox="allow-scripts"
                    srcDoc={iframeSrcDoc}
                    className="w-full h-full border border-border-subtle rounded-[0.55rem] bg-bg-surface"
                  />
                </div>
              ) : (
                <div className="flex-1 min-h-0 overflow-y-auto p-5 bg-bg-inset">
                  <pre className="mono m-0 p-4 rounded-[0.55rem] bg-bg-surface border border-border-subtle text-[0.8rem] leading-relaxed text-text-primary overflow-x-auto">
                    <code>{docData.content}</code>
                  </pre>
                </div>
              )
            ) : docData ? (
              <>
                {tocOpen && tocItems.length > 0 ? (
                  <aside
                    data-testid="doc-viewer-toc"
                    className="w-[15rem] shrink-0 border-r border-border-subtle bg-bg-inset overflow-y-auto p-3 flex flex-col gap-1"
                  >
                    <div className="flex items-center gap-1.5 px-2 pb-1.5 text-[0.72rem] font-semibold uppercase tracking-wide text-text-muted">
                      <ListTree className="w-3.5 h-3.5" />
                      <span>文档大纲</span>
                    </div>
                    {tocItems.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => handleJumpToHeading(item.id)}
                        className={`text-left px-2 py-1 rounded-[0.35rem] text-[0.78rem] text-text-secondary hover:text-text-primary hover:bg-bg-elevated truncate cursor-pointer ${
                          item.level === 2 ? 'pl-4' : item.level === 3 ? 'pl-6 text-[0.74rem]' : 'font-medium'
                        }`}
                        title={item.text}
                      >
                        {item.text}
                      </button>
                    ))}
                  </aside>
                ) : null}

                <div
                  ref={bodyScrollRef}
                  data-testid="doc-viewer-markdown-body"
                  className="flex-1 min-w-0 overflow-y-auto px-8 py-6"
                >
                  <div className="max-w-[56rem] mx-auto">
                    {docData.filesTouched && docData.filesTouched.length > 0 ? (
                      <div className="mb-4 px-3 py-2 rounded-[0.5rem] bg-bg-inset border border-border-subtle flex items-center gap-1.5 flex-wrap text-[0.75rem] text-text-secondary">
                        <ExternalLink className="w-3.5 h-3.5 text-text-muted shrink-0" />
                        <span>关联文件：</span>
                        {docData.filesTouched.map((file) => (
                          <code
                            key={file}
                            className="mono px-1.5 py-0.5 rounded-[0.28rem] bg-bg-surface border border-border-subtle text-text-primary"
                          >
                            {file}
                          </code>
                        ))}
                      </div>
                    ) : null}
                    <MarkdownView content={docData.content} headingIds richLayout />
                  </div>
                </div>
              </>
            ) : null}
          </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
