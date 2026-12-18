import fs from 'node:fs';
import path from 'node:path';
import type { ProjectDto } from '@shared/domain';

const IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.turbo',
  '.beeclaw-worktrees',
  '.sa-worktrees',
  'coverage',
  '.gradle',
  'target',
]);

const ENTRY_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'package.json',
  'tsconfig.json',
  'build.gradle',
  'build.gradle.kts',
  'pom.xml',
  'Cargo.toml',
  'pyproject.toml',
  'go.mod',
];

const MAX_ROUTER_CODEMAP_CHARS = 800;
const MAX_WORKER_CODEMAP_CHARS = 3000;

/**
 * 零 LLM 消耗的轻量级静态项目代码地图服务（按 projectId 隔离缓存）。
 */
export class ProjectCodeMapService {
  constructor(private readonly userDataDir: string) {}

  private cachePath(projectId: string): string {
    return path.join(this.userDataDir, 'project-cache', projectId, 'codemap.md');
  }

  refresh(project: ProjectDto): string {
    if (!project.rootPath || !fs.existsSync(project.rootPath)) {
      return '';
    }
    const content = this.scanRepo(project.rootPath, project.name);
    try {
      const target = this.cachePath(project.id);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    } catch {
      // Cache write failure should never crash main flow
    }
    return content;
  }

  getForRouter(project: ProjectDto): string {
    const full = this.readOrRefresh(project);
    if (!full) return '';
    return full.length > MAX_ROUTER_CODEMAP_CHARS
      ? `${full.slice(0, MAX_ROUTER_CODEMAP_CHARS).trimEnd()}\n…`
      : full;
  }

  getForWorker(project: ProjectDto): string {
    const full = this.readOrRefresh(project);
    if (!full) return '';
    return full.length > MAX_WORKER_CODEMAP_CHARS
      ? `${full.slice(0, MAX_WORKER_CODEMAP_CHARS).trimEnd()}\n…`
      : full;
  }

  private readOrRefresh(project: ProjectDto): string {
    const file = this.cachePath(project.id);
    if (fs.existsSync(file)) {
      try {
        const stat = fs.statSync(file);
        if (Date.now() - stat.mtimeMs < 5 * 60 * 1000) {
          return fs.readFileSync(file, 'utf8');
        }
      } catch {
        // Fall through to refresh
      }
    }
    return this.refresh(project);
  }

  private scanRepo(rootPath: string, projectName: string): string {
    const lines: string[] = [`# ${projectName} 目录概览`];
    const foundEntries = ENTRY_FILES.filter((f) => fs.existsSync(path.join(rootPath, f)));
    if (foundEntries.length > 0) {
      lines.push(`关键入口配置: ${foundEntries.join(', ')}`);
    }

    let topEntries: fs.Dirent[];
    try {
      topEntries = fs.readdirSync(rootPath, { withFileTypes: true });
    } catch {
      return lines.join('\n');
    }

    const dirs = topEntries
      .filter((e) => e.isDirectory() && !IGNORE_DIRS.has(e.name) && !e.name.startsWith('.beeclaw'))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 20);

    for (const dir of dirs) {
      const subPath = path.join(rootPath, dir.name);
      let children: string[] = [];
      try {
        children = fs
          .readdirSync(subPath, { withFileTypes: true })
          .filter((c) => !IGNORE_DIRS.has(c.name) && !c.name.startsWith('.'))
          .sort((a, b) => a.name.localeCompare(b.name))
          .slice(0, 12)
          .map((c) => (c.isDirectory() ? `${c.name}/` : c.name));
      } catch {
        children = [];
      }
      lines.push(
        children.length > 0 ? `- ${dir.name}/: ${children.join(', ')}` : `- ${dir.name}/`,
      );
    }

    return lines.join('\n');
  }
}
