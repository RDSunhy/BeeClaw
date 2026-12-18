import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '@renderer/components/ui/Button';

interface ErrorBoundaryProps {
  children: ReactNode;
  sectionName?: string;
  compact?: boolean;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: '',
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || '发生未知渲染异常',
    };
  }

  override componentDidCatch(_error: Error, _errorInfo: ErrorInfo): void {
    // Captured in component state for safe local recovery without crashing the whole renderer.
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: '' });
    this.props.onReset?.();
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const title = this.props.sectionName
      ? `${this.props.sectionName}渲染异常`
      : '页面局部渲染异常';

    if (this.props.compact) {
      return (
        <div
          role="alert"
          data-testid="error-boundary-fallback"
          className="rounded-[0.55rem] bg-tint-danger border border-status-danger p-3 flex items-center justify-between gap-3 text-[0.8rem]"
        >
          <div className="min-w-0">
            <div className="font-semibold text-status-danger">{title}</div>
            <div className="text-[0.75rem] text-text-secondary break-all">
              {this.state.errorMessage}
            </div>
          </div>
          <Button size="sm" variant="secondary" onClick={this.handleReset}>
            重试渲染
          </Button>
        </div>
      );
    }

    return (
      <div
        role="alert"
        data-testid="error-boundary-fallback"
        className="w-full h-full flex items-center justify-center p-6 bg-bg-base"
      >
        <div className="max-w-[30rem] w-full rounded-[0.7rem] bg-bg-surface border border-status-danger p-5 flex flex-col gap-3">
          <div className="text-[0.95rem] font-bold text-status-danger">{title}</div>
          <div className="text-[0.82rem] text-text-secondary break-all">
            {this.state.errorMessage}
          </div>
          <div className="flex items-center gap-2 pt-1">
            <Button size="sm" variant="primary" onClick={this.handleReset}>
              重试当前视图
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                window.location.reload();
              }}
            >
              重新加载窗口
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
