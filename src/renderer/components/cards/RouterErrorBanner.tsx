import { AlertTriangle, RotateCcw, Settings } from 'lucide-react';
import type { ErrorCardPayload } from '@shared/domain';
import { Button } from '@renderer/components/ui/Button';

interface RouterErrorBannerProps {
  payload: ErrorCardPayload;
  onRetry: () => void;
  onGoSettings: () => void;
}

/** CARD-04: Router error & retry bar. No inputs allowed (D61). */
export function RouterErrorBanner({
  payload,
  onRetry,
  onGoSettings,
}: RouterErrorBannerProps) {
  return (
    <div
      data-testid="card-04-error"
      className="rounded-[0.5rem] bg-tint-danger border border-status-danger px-3 py-2 flex items-center justify-between gap-3 flex-wrap"
    >
      <div className="flex items-center gap-2 text-[0.82rem] text-status-danger min-w-0">
        <AlertTriangle className="w-4 h-4 shrink-0" />
        <span className="truncate">{payload.message}</span>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {payload.retryable ? (
          <Button
            size="sm"
            variant="danger"
            icon={<RotateCcw className="w-3.5 h-3.5" />}
            onClick={onRetry}
          >
            重试
          </Button>
        ) : null}
        {payload.showSettingsLink ? (
          <Button
            size="sm"
            variant="secondary"
            icon={<Settings className="w-3.5 h-3.5" />}
            onClick={onGoSettings}
          >
            去设置
          </Button>
        ) : null}
      </div>
    </div>
  );
}
