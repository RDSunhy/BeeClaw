import { FileText, Image as ImageIcon, X } from 'lucide-react';
import type { DraftFile, DraftImage, DraftPaste } from '@shared/domain';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';

interface AttachmentBarProps {
  images: DraftImage[];
  files?: DraftFile[];
  pastes?: DraftPaste[];
  onRemoveImage?: (id: string) => void;
  onRemoveFile?: (id: string) => void;
  onRemovePaste?: (id: string) => void;
  onUpdatePaste?: (id: string, nextContent: string) => void;
  readonly?: boolean;
}

export function AttachmentBar({
  images,
  files = [],
  pastes = [],
  onRemoveImage,
  onRemoveFile,
  onRemovePaste,
  onUpdatePaste,
  readonly = false,
}: AttachmentBarProps) {
  const openImagePreview = useOverlayStore((s) => s.openImagePreview);
  const openPasteEditModal = useOverlayStore((s) => s.openPasteEditModal);

  if (images.length === 0 && files.length === 0 && pastes.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-2 pb-1.5">
      {images.map((img) => {
        const previewSrc = `file://${img.localCachePath}`;
        return (
          <div
            key={img.id}
            className="relative group rounded-[0.42rem] bg-bg-elevated border border-border-strong px-2 py-1 flex items-center gap-1.5 text-[0.76rem]"
          >
            <button
              type="button"
              onClick={() => openImagePreview(previewSrc)}
              className="flex items-center gap-1.5 text-text-primary hover:text-brand-primary cursor-pointer"
            >
              <ImageIcon className="w-3.5 h-3.5 text-brand-primary" />
              <span className="max-w-[8rem] truncate">{img.name}</span>
            </button>
            {!readonly && onRemoveImage ? (
              <button
                type="button"
                aria-label={`移除图片 ${img.name}`}
                onClick={() => onRemoveImage(img.id)}
                className="text-text-muted hover:text-status-danger cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            ) : null}
          </div>
        );
      })}

      {files.map((file) => (
        <div
          key={file.id}
          className="rounded-[0.42rem] bg-bg-elevated border border-border-subtle px-2 py-1 flex items-center gap-1.5 text-[0.76rem] text-text-secondary"
        >
          <FileText className="w-3.5 h-3.5 text-status-info" />
          <span className="max-w-[10rem] truncate">{file.name}</span>
          {!readonly && onRemoveFile ? (
            <button
              type="button"
              aria-label={`移除文件 ${file.name}`}
              onClick={() => onRemoveFile(file.id)}
              className="text-text-muted hover:text-status-danger cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          ) : null}
        </div>
      ))}

      {pastes.map((paste) => (
        <div
          key={paste.id}
          className="rounded-[0.42rem] bg-tint-primary/60 border border-brand-primary/40 px-2 py-1 flex items-center gap-1.5 text-[0.76rem]"
        >
          <button
            type="button"
            onClick={() =>
              openPasteEditModal({
                pasteId: paste.id,
                content: paste.content,
                onSave: (next) => onUpdatePaste?.(paste.id, next),
              })
            }
            className="flex items-center gap-1 text-text-primary hover:text-brand-primary cursor-pointer"
          >
            <FileText className="w-3.5 h-3.5 text-brand-primary" />
            <span>粘贴的文本 · {paste.lineCount} 行</span>
          </button>
          {!readonly && onRemovePaste ? (
            <button
              type="button"
              aria-label="移除折叠文本"
              onClick={() => onRemovePaste(paste.id)}
              className="text-text-muted hover:text-status-danger cursor-pointer"
            >
              <X className="w-3 h-3" />
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}
