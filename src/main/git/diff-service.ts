import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ERROR_CODES } from '@shared/constants';
import type {
  AccessMode,
  DiffFileContentResponse,
  DiffFileSummary,
  DiffSummaryResponse,
  DiffViolation,
  GuardrailDto,
  WorkerEventDto,
} from '@shared/domain';
import { BeeclawError } from '@shared/result';
import { evaluateGuardrailRules } from '@main/guardrail/guardrail-hook-server';
import type { GitService } from './git-service';

export const MAX_DIFF_LINES = 2000;
export const MAX_DIFF_BYTES = 512 * 1024;

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function assertFileInsideWorktree(worktreePath: string, filePath: string): string {
  const resolvedWt = path.resolve(worktreePath);
  const resolvedTarget = path.resolve(resolvedWt, filePath);
  const rel = path.relative(resolvedWt, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new BeeclawError(
      ERROR_CODES.ERR_PATH_OUTSIDE_WORKTREE,
      `文件路径越界（禁止访问 worktree 外部路径）: ${filePath}`,
    );
  }
  return resolvedTarget;
}

function buildSyntheticAddedUnifiedDiff(filePath: string, content: string): string {
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const body = lines.map((line) => `+${line}`).join('\n');
  return [
    `--- /dev/null`,
    `+++ b/${filePath}`,
    `@@ -0,0 +1,${Math.max(1, lines.length)} @@`,
    body,
  ]
    .filter(Boolean)
    .join('\n');
}

export class DiffService {
  constructor(private readonly gitService: GitService) {}

  async getDiffSummary(
    worktreePath: string,
    baseCommitSha: string | null,
    violations: DiffViolation[],
  ): Promise<DiffSummaryResponse> {
    if (!fs.existsSync(worktreePath) || !(await this.gitService.isGitRepo(worktreePath))) {
      return {
        baseCommitSha,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        violations,
      };
    }

    const baseRef = baseCommitSha || (await this.gitService.getHeadSha(worktreePath)) || 'HEAD';
    const [statusEntries, numstats] = await Promise.all([
      this.gitService.getStatusPorcelainZ(worktreePath),
      this.gitService.getDiffNumstat(worktreePath, baseRef),
    ]);

    const violationFiles = new Set(
      violations.filter((v) => v.kind === 'file').map((v) => v.target),
    );
    const numstatByPath = new Map(numstats.map((n) => [n.filePath, n]));
    const statusActivePaths = new Set(statusEntries.map((s) => s.filePath));
    const summaryMap = new Map<string, DiffFileSummary>();

    for (const stat of numstats) {
      if (!stat.filePath) continue;
      summaryMap.set(stat.filePath, {
        filePath: stat.filePath,
        changeType: stat.origPath ? 'renamed' : 'modified',
        additions: stat.additions,
        deletions: stat.deletions,
        hasViolation: violationFiles.has(stat.filePath),
      });
    }

    for (const st of statusEntries) {
      if (st.filePath.startsWith('.beeclaw-inputs/')) {
        continue;
      }
      const code = `${st.indexStatus}${st.worktreeStatus}`;
      let changeType: DiffFileSummary['changeType'] = 'modified';
      if (code === '??' || st.indexStatus === 'A' || st.worktreeStatus === 'A') {
        changeType = 'added';
      } else if (st.indexStatus === 'D' || st.worktreeStatus === 'D') {
        changeType = 'deleted';
      } else if (st.indexStatus === 'R' || st.worktreeStatus === 'R') {
        changeType = 'renamed';
      }

      const existing = summaryMap.get(st.filePath);
      let additions = existing?.additions ?? 0;
      let deletions = existing?.deletions ?? 0;

      if (changeType === 'renamed' && st.origPath && st.origPath !== st.filePath) {
        const origSummary = summaryMap.get(st.origPath);
        if (origSummary && !statusActivePaths.has(st.origPath)) {
          if (numstatByPath.get(st.filePath)?.origPath !== st.origPath) {
            additions += origSummary.additions;
            deletions += origSummary.deletions;
          }
          summaryMap.delete(st.origPath);
        }
      }

      if ((code === '??' || code === ' A') && !numstatByPath.has(st.filePath)) {
        try {
          const fullPath = assertFileInsideWorktree(worktreePath, st.filePath);
          const stat = fs.statSync(fullPath);
          if (stat.isFile() && stat.size <= MAX_DIFF_BYTES) {
            const buf = fs.readFileSync(fullPath);
            if (!isBinaryBuffer(buf)) {
              const lines = buf.toString('utf8').split(/\r?\n/);
              if (lines.length > 0 && lines[lines.length - 1] === '') {
                lines.pop();
              }
              additions = lines.length;
            }
          }
        } catch {
          // Ignore unreadable untracked file stats
        }
      }

      summaryMap.set(st.filePath, {
        filePath: st.filePath,
        changeType,
        additions,
        deletions,
        hasViolation: violationFiles.has(st.filePath),
      });
    }

    const files = Array.from(summaryMap.values()).sort((a, b) =>
      a.filePath.localeCompare(b.filePath),
    );
    return {
      baseCommitSha,
      files,
      totalAdditions: files.reduce((acc, f) => acc + f.additions, 0),
      totalDeletions: files.reduce((acc, f) => acc + f.deletions, 0),
      violations,
    };
  }

  async getDiffFile(
    worktreePath: string,
    baseCommitSha: string | null,
    filePath: string,
  ): Promise<DiffFileContentResponse> {
    const resolvedFile = assertFileInsideWorktree(worktreePath, filePath);
    const baseRef = baseCommitSha || (await this.gitService.getHeadSha(worktreePath)) || 'HEAD';

    const oldBuf = await this.gitService.getFileAtCommit(worktreePath, baseRef, filePath);
    const newBuf = fs.existsSync(resolvedFile) && fs.statSync(resolvedFile).isFile()
      ? fs.readFileSync(resolvedFile)
      : null;

    if ((oldBuf && isBinaryBuffer(oldBuf)) || (newBuf && isBinaryBuffer(newBuf))) {
      return {
        filePath,
        oldText: '',
        newText: '',
        unifiedDiff: '',
        truncated: true,
        reason: '检测到二进制文件，已跳过 Diff 渲染，请在外部编辑器查看。',
      };
    }

    if (
      (oldBuf && oldBuf.byteLength > MAX_DIFF_BYTES) ||
      (newBuf && newBuf.byteLength > MAX_DIFF_BYTES)
    ) {
      return {
        filePath,
        oldText: '',
        newText: '',
        unifiedDiff: '',
        truncated: true,
        reason: `文件内容超过 ${Math.round(MAX_DIFF_BYTES / 1024)} KB 限制，已截断展示。`,
      };
    }

    const oldText = oldBuf ? oldBuf.toString('utf8') : '';
    const newText = newBuf ? newBuf.toString('utf8') : '';
    let unifiedDiff = await this.gitService.getDiffFile(worktreePath, baseRef, filePath);

    if (!unifiedDiff && !oldBuf && newBuf) {
      unifiedDiff = buildSyntheticAddedUnifiedDiff(filePath, newText);
    }

    const lineCount = unifiedDiff ? unifiedDiff.split(/\r?\n/).length : 0;
    if (
      Buffer.byteLength(unifiedDiff, 'utf8') > MAX_DIFF_BYTES ||
      lineCount > MAX_DIFF_LINES
    ) {
      return {
        filePath,
        oldText: '',
        newText: '',
        unifiedDiff: '',
        truncated: true,
        reason: `Diff 超过 ${MAX_DIFF_LINES} 行或 ${Math.round(MAX_DIFF_BYTES / 1024)} KB 上限，已截断展示。`,
      };
    }

    return {
      filePath,
      oldText,
      newText,
      unifiedDiff,
      truncated: false,
    };
  }

  async captureWorkingTreeFingerprint(repoPath: string): Promise<Map<string, string> | null> {
    if (!fs.existsSync(repoPath) || !(await this.gitService.isGitRepo(repoPath))) {
      return null;
    }
    const [statusEntries, diffNames] = await Promise.all([
      this.gitService.getStatusPorcelainZ(repoPath),
      this.gitService.getDiffNameOnly(repoPath, 'HEAD'),
    ]);
    const trackedPaths = new Set<string>(
      [...statusEntries.map((s) => s.filePath), ...diffNames].filter(
        (rel) => rel && !rel.startsWith('.beeclaw-inputs/'),
      ),
    );
    const fingerprint = new Map<string, string>();
    const resolvedRoot = path.resolve(repoPath);
    for (const relPath of trackedPaths) {
      const absPath = path.resolve(resolvedRoot, relPath);
      if (!fs.existsSync(absPath)) {
        fingerprint.set(relPath, '__DELETED__');
        continue;
      }
      try {
        const stat = fs.lstatSync(absPath);
        if (stat.isSymbolicLink()) {
          fingerprint.set(relPath, `symlink:${fs.readlinkSync(absPath)}`);
        } else if (stat.isFile()) {
          const digest = createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
          fingerprint.set(relPath, digest);
        } else {
          fingerprint.set(relPath, '__DIR__');
        }
      } catch {
        fingerprint.set(relPath, '__UNREADABLE__');
      }
    }
    return fingerprint;
  }

  /** D33: PostTurnDiffScanner inspects commands & modified paths after worker completion. */
  async scanPostTurnViolations(params: {
    rules: GuardrailDto[];
    roleAccessMode: AccessMode;
    allowWorkerNetwork: boolean;
    worktreePath: string;
    baseCommitSha: string | null;
    stageEvents: WorkerEventDto[];
    readonlyMutatedFiles?: readonly string[];
  }): Promise<DiffViolation[]> {
    const enabledRules = params.rules.filter(
      (r) => r.projectOverrideEnabled ?? r.enabled,
    );
    if (enabledRules.length === 0 && params.roleAccessMode !== 'read-only') {
      return [];
    }

    const violations: DiffViolation[] = [];
    const seen = new Set<string>();
    const addViolation = (v: DiffViolation) => {
      const key = `${v.kind}:${v.ruleName}:${v.target}`;
      if (!seen.has(key)) {
        seen.add(key);
        violations.push(v);
      }
    };

    for (const ev of params.stageEvents) {
      if (ev.eventType === 'command' && typeof ev.payload.command === 'string') {
        const hit = evaluateGuardrailRules({
          rules: enabledRules,
          roleAccessMode: params.roleAccessMode,
          allowWorkerNetwork: params.allowWorkerNetwork,
          worktreePath: params.worktreePath,
          toolName: 'shell',
          command: ev.payload.command,
        });
        if (hit.hit) {
          addViolation({
            kind: 'command',
            ruleId: hit.ruleId,
            ruleName: hit.ruleName,
            target: hit.commandOrPath,
          });
        }
      }
    }

    if (params.roleAccessMode === 'read-only') {
      for (const relPath of params.readonlyMutatedFiles ?? []) {
        addViolation({
          kind: 'file',
          ruleId: 'readonly-role-write',
          ruleName: '只读角色禁止修改仓库文件',
          target: relPath,
        });
      }
      return violations;
    }

    if (
      fs.existsSync(params.worktreePath) &&
      (await this.gitService.isGitRepo(params.worktreePath))
    ) {
      const baseRef = params.baseCommitSha || (await this.gitService.getHeadSha(params.worktreePath)) || 'HEAD';
      const [statusEntries, diffNames] = await Promise.all([
        this.gitService.getStatusPorcelainZ(params.worktreePath),
        this.gitService.getDiffNameOnly(params.worktreePath, baseRef),
      ]);
      const changedPaths = new Set<string>([
        ...statusEntries.map((s) => s.filePath),
        ...diffNames,
      ]);

      for (const relPath of changedPaths) {
        const hit = evaluateGuardrailRules({
          rules: enabledRules,
          roleAccessMode: params.roleAccessMode,
          allowWorkerNetwork: params.allowWorkerNetwork,
          worktreePath: params.worktreePath,
          toolName: 'edit_file',
          filePath: relPath,
        });
        if (hit.hit) {
          addViolation({
            kind: 'file',
            ruleId: hit.ruleId,
            ruleName: hit.ruleName,
            target: relPath,
          });
        }
      }
    }

    return violations;
  }
}
