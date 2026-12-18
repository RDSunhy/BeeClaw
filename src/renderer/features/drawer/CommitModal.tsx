import { useEffect, useState } from 'react';
import { ERROR_CODES } from '@shared/constants';
import type { CommitContextDto } from '@shared/domain';
import { Button } from '@renderer/components/ui/Button';
import { Dialog } from '@renderer/components/ui/Dialog';
import { Textarea } from '@renderer/components/ui/Input';
import { Select } from '@renderer/components/ui/Select';
import { useDrawerStore } from '@renderer/stores/use-drawer-store';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';
import { findWritableRoleForRequirement } from '@renderer/utils/ux-helpers';

/** D47 / D68: Local-only git commit modal with pre-commit hook failure 3-exit recovery. */
export function CommitModal() {
  const modal = useOverlayStore((s) => s.commitModal);
  const closeCommitModal = useOverlayStore((s) => s.closeCommitModal);
  const setCommitModalError = useOverlayStore((s) => s.setCommitModalError);
  const pushToast = useOverlayStore((s) => s.pushToast);
  const detail = useDrawerStore((s) => s.detail);
  const refreshDetail = useDrawerStore((s) => s.refreshDetail);
  const roles = useSettingsStore((s) => s.roles);
  const activeProject = useWorkspaceStore((s) => s.activeProject);

  const [message, setMessage] = useState(modal?.defaultMessage ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [fixTargetRoleId, setFixTargetRoleId] = useState('');
  const [commitContext, setCommitContext] = useState<CommitContextDto | null>(null);
  const [amendMode, setAmendMode] = useState(false);

  const modalProjectId = modal?.projectId;
  const modalSessionId = modal?.sessionId;
  const modalReqId = modal?.reqId;
  const modalDefaultMessage = modal?.defaultMessage;

  useEffect(() => {
    setMessage(modalDefaultMessage ?? '');
    setCommitContext(null);
    setAmendMode(false);
    if (!modalProjectId || !modalSessionId || !modalReqId) return;
    let cancelled = false;
    void window.beeclaw
      .getCommitContext({
        projectId: modalProjectId,
        sessionId: modalSessionId,
        reqId: modalReqId,
      })
      .then((res) => {
        if (cancelled || !res.ok) return;
        setCommitContext(res.data);
        if (res.data.canAmend) {
          setAmendMode(true);
          if (res.data.lastCommitMessage) {
            setMessage(res.data.lastCommitMessage);
          }
        }
      });
    return () => {
      cancelled = true;
    };
  }, [modalProjectId, modalSessionId, modalReqId, modalDefaultMessage]);

  if (!modal) return null;

  const modalDetail = detail && detail.requirement.id === modal.reqId ? detail : null;
  const enabledRoleIds =
    activeProject && activeProject.id === modal.projectId
      ? activeProject.enabledRoleIds
      : roles.filter((r) => r.enabled).map((r) => r.id);

  const fixRoleOptions = (() => {
    const map = new Map<string, string>();
    if (modalDetail) {
      for (const s of modalDetail.stages) {
        map.set(s.roleId, s.roleSnapshot.roleName);
      }
    }
    for (const r of roles) {
      if (r.enabled && enabledRoleIds.includes(r.id)) {
        map.set(r.id, r.name);
      }
    }
    return Array.from(map.entries()).map(([value, label]) => {
      const roleObj = roles.find((r) => r.id === value);
      return {
        value,
        label: roleObj?.accessMode === 'read-only' ? `${label}（只读）` : label,
      };
    });
  })();

  const defaultFixRoleId =
    findWritableRoleForRequirement(modalDetail, roles, enabledRoleIds) ??
    fixRoleOptions[0]?.value ??
    modalDetail?.requirement.currentRoleId ??
    'role-dev';

  const effectiveFixRoleId = fixRoleOptions.some((opt) => opt.value === fixTargetRoleId)
    ? fixTargetRoleId
    : defaultFixRoleId;
  const selectedFixRole = roles.find((r) => r.id === effectiveFixRoleId);
  const isReadonlyFixRole = selectedFixRole?.accessMode === 'read-only';

  async function handleCommit(noVerify = false) {
    if (!modal || !message.trim()) return;
    setSubmitting(true);
    try {
      const res = await window.beeclaw.commitFinal({
        projectId: modal.projectId,
        sessionId: modal.sessionId,
        reqId: modal.reqId,
        commitMessage: message.trim(),
        noVerify,
        amend: Boolean(commitContext?.canAmend && amendMode),
      });

      if (!res.ok) {
        if (res.error.code === ERROR_CODES.ERR_COMMIT_HOOK_FAILED) {
          const stderr = String(res.error.details?.stderr ?? res.error.message);
          setCommitModalError(stderr);
          return;
        }
        pushToast('danger', res.error.message);
        return;
      }

      closeCommitModal();
      await refreshDetail(modal.projectId, modal.sessionId);
      pushToast('success', `已完成本地提交 (${res.data.commitSha ?? 'done'})`);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAutoFixByWorker(forceReadonly = false) {
    if (!modal || !effectiveFixRoleId) return;
    setSubmitting(true);
    try {
      const stderr = modal.hookErrorStderr ?? 'pre-commit hook 校验失败';
      const currentStage =
        modalDetail?.stages.find((s) => s.id === modalDetail.requirement.currentStageId) ??
        modalDetail?.stages[modalDetail.stages.length - 1];
      const stageContext = currentStage
        ? `当前阶段：${currentStage.roleSnapshot.roleName}（${currentStage.roleSnapshot.assignee || '未命名'}）\n`
        : '';
      const res = await window.beeclaw.sendDirect({
        projectId: modal.projectId,
        sessionId: modal.sessionId,
        reqId: modal.reqId,
        actionType: 'rework',
        targetRoleId: effectiveFixRoleId,
        forceReadonly,
        images: [],
        message: `请修复本地 git commit pre-commit hook 报错：\n${stageContext}${stderr}`,
      });
      if (!res.ok) {
        pushToast('danger', res.error.message);
        return;
      }
      setFixTargetRoleId('');
      closeCommitModal();
      await refreshDetail(modal.projectId, modal.sessionId);
      pushToast('info', '已携带 hook 报错交由 Worker 修复并插回队首');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={Boolean(modal)}
      onOpenChange={(open) => !open && closeCommitModal()}
      title={
        commitContext?.workspaceMode === 'direct'
          ? `主工作区本地提交需求 #${modal.reqId}（仅 commit，不推送）`
          : `本地提交需求 #${modal.reqId}（仅 commit 到任务分支，不合并、不推送）`
      }
      maxWidthClass="max-w-[38rem]"
      footer={
        modal.hookErrorStderr ? (
          <>
            <Button
              size="sm"
              variant="ghost"
              data-testid="commit-open-editor-btn"
              onClick={() =>
                void window.beeclaw.openExternal({
                  projectId: modal.projectId,
                  reqId: modal.reqId,
                  kind: 'editor',
                })
              }
            >
              在编辑器中打开
            </Button>
            <Button
              size="sm"
              variant="secondary"
              data-testid="commit-no-verify-btn"
              loading={submitting}
              onClick={() => void handleCommit(true)}
            >
              跳过 hooks 提交 (--no-verify)
            </Button>
            {isReadonlyFixRole ? (
              <Button
                size="sm"
                variant="danger"
                loading={submitting}
                onClick={() => void handleAutoFixByWorker(true)}
              >
                仍发给只读角色
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="primary"
              data-testid="commit-auto-fix-btn"
              loading={submitting}
              disabled={!effectiveFixRoleId || isReadonlyFixRole}
              onClick={() => void handleAutoFixByWorker(false)}
            >
              交给 Worker 自动修复
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={closeCommitModal}>
              取消
            </Button>
            <Button
              variant="success"
              data-testid="commit-submit-btn"
              loading={submitting}
              disabled={!message.trim()}
              onClick={() => void handleCommit(false)}
            >
              {commitContext?.canAmend && amendMode ? '合并到上次提交 (--amend)' : '确认本地提交'}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-3">
        {commitContext?.canAmend ? (
          <div
            data-testid="commit-amend-options"
            className="rounded-[0.5rem] bg-bg-inset border border-border-subtle p-2.5 flex flex-col gap-1.5 text-[0.8rem]"
          >
            <div className="text-[0.78rem] font-semibold text-text-secondary">
              检测到当前分支最新提交属于本需求且尚未推送，选择提交方式：
            </div>
            <label className="flex items-center gap-2 cursor-pointer text-text-primary">
              <input
                type="radio"
                name={`commit-amend-mode-${modal.reqId}`}
                data-testid="commit-mode-amend"
                checked={amendMode}
                onChange={() => {
                  setAmendMode(true);
                  if (commitContext.lastCommitMessage) {
                    setMessage(commitContext.lastCommitMessage);
                  }
                }}
              />
              <span>合并到上次提交（git commit --amend，推荐）</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer text-text-secondary">
              <input
                type="radio"
                name={`commit-amend-mode-${modal.reqId}`}
                data-testid="commit-mode-new"
                checked={!amendMode}
                onChange={() => {
                  setAmendMode(false);
                  setMessage(modal.defaultMessage);
                }}
              />
              <span>新增一条提交</span>
            </label>
          </div>
        ) : null}

        <div>
          <label className="block text-[0.8rem] text-text-secondary mb-1">
            提交信息（Commit Message）
          </label>
          <Textarea
            data-testid="commit-message-input"
            rows={3}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        </div>

        {modal.hookErrorStderr ? (
          <div
            data-testid="commit-hook-stderr"
            className="rounded-[0.5rem] bg-tint-danger border border-status-danger p-3 flex flex-col gap-2"
          >
            <div className="text-[0.82rem] font-bold text-status-danger">
              pre-commit hook 检查未通过
            </div>
            <pre className="mono m-0 whitespace-pre-wrap text-[0.76rem] text-text-primary overflow-x-auto">
              {modal.hookErrorStderr}
            </pre>
            {fixRoleOptions.length > 0 ? (
              <div className="flex flex-col gap-1.5 pt-1 border-t border-status-danger/30">
                <div className="flex items-center gap-2">
                  <span className="text-[0.78rem] text-text-secondary shrink-0">
                    修复目标角色：
                  </span>
                  <Select
                    value={effectiveFixRoleId}
                    onValueChange={setFixTargetRoleId}
                    options={fixRoleOptions}
                    ariaLabel="修复目标角色"
                  />
                </div>
                {isReadonlyFixRole ? (
                  <div className="text-[0.75rem] text-status-danger">
                    ⚠ 所选角色为只读权限，不可修改文件；建议切换为可写角色（如开发），或手动点击「仍发给只读角色」。
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
