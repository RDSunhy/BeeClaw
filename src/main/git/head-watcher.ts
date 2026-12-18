import fs from 'node:fs';
import path from 'node:path';
import type { ProjectDto } from '@shared/domain';
import type { ProjectRepository } from '@main/db/repositories/project-repository';
import type { GitService } from './git-service';

export class HeadWatcher {
  private readonly watchers: fs.FSWatcher[] = [];
  private debounceTimer: NodeJS.Timeout | null = null;
  private watchedProject: ProjectDto | null = null;
  private lastKnownBranch: string | null = null;
  private syncing = false;

  constructor(
    private readonly gitService: GitService,
    private readonly projectRepo: ProjectRepository,
    private readonly onBranchChanged?: (ev: { projectId: string; baseBranch: string }) => void,
    private readonly debounceMs = 300,
  ) {}

  async watchProject(project: ProjectDto | null): Promise<void> {
    this.stop();
    this.watchedProject = project;
    this.lastKnownBranch = project?.baseBranch ?? null;
    if (!project) return;

    if (!(await this.gitService.isGitRepo(project.rootPath))) {
      return;
    }

    const { gitDir } = await this.gitService.verifyGitRepo(project.rootPath);
    await this.syncNow();

    const attachWatcher = (dirPath: string, kind: 'gitDir' | 'headsDir') => {
      if (!fs.existsSync(dirPath)) return;
      try {
        const watcher = fs.watch(dirPath, (_eventType, filename) => {
          const name = filename ? String(filename) : '';
          if (kind === 'gitDir') {
            if (!name || name === 'HEAD' || name === 'packed-refs') {
              this.scheduleSync();
            }
            return;
          }

          const trackedBranch = this.lastKnownBranch;
          const isDetached = !trackedBranch || trackedBranch.startsWith('detached@');
          if (isDetached) return;
          const topSegment = trackedBranch.split('/')[0];
          if (!name || name === topSegment) {
            this.scheduleSync();
          }
        });
        watcher.on('error', () => {
          // Ignore transient filesystem watch errors cleanly
        });
        this.watchers.push(watcher);
      } catch {
        // Watching optional if host fs forbids extra descriptors
      }
    };

    attachWatcher(gitDir, 'gitDir');
    attachWatcher(path.join(gitDir, 'refs', 'heads'), 'headsDir');
  }

  private scheduleSync(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.syncNow();
    }, this.debounceMs);
    this.debounceTimer.unref();
  }

  async syncNow(): Promise<string | null> {
    const project = this.watchedProject;
    if (!project || this.syncing) return null;
    this.syncing = true;
    try {
      if (!(await this.gitService.isGitRepo(project.rootPath))) {
        return null;
      }
      const latestBranch = await this.gitService.getCurrentBranch(project.rootPath);
      if (latestBranch !== this.lastKnownBranch) {
        this.lastKnownBranch = latestBranch;
        this.watchedProject = { ...project, baseBranch: latestBranch };
        this.projectRepo.update(project.id, { baseBranch: latestBranch });
        this.onBranchChanged?.({
          projectId: project.id,
          baseBranch: latestBranch,
        });
      }
      return latestBranch;
    } finally {
      this.syncing = false;
    }
  }

  stop(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const watcher of this.watchers.splice(0)) {
      try {
        watcher.close();
      } catch {
        // ignore close errors
      }
    }
    this.watchedProject = null;
  }
}
