# Security Policy

## Local-First Security Model

BeeClaw is a local-only desktop application. By design:
- BeeClaw **never** reads, parses, copies, or prints `~/.codex/config.toml` or `~/.codex/auth.json`; managed `CODEX_HOME` isolation uses OS-level links only.
- Spawned Codex subprocesses explicitly strip `OPENAI_API_KEY` and `CODEX_API_KEY`.
- Local HTTP MCP and `PreToolUse` Hook endpoints bind to `127.0.0.1` only and require per-session random Bearer tokens.
- Exported `.beeclaw-backup.json` files and structured logs are redacted and never include API keys or tokens.
- Runtime Git operations strictly forbid `git push`, `git merge`, `git rebase`, `git pull`, and `git reset --hard`.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub Issues.

Instead, report them privately via GitHub Security Advisories:
- https://github.com/RDSunhy/BeeClaw/security/advisories/new

Please include:
- A clear description of the vulnerability and reproduction steps.
- Affected OS, Node/Electron version, and BeeClaw version.
- Any potential impact (e.g., sandbox escape, command injection, secret leakage).

Never attach real API keys, `~/.codex/auth.json`, SQLite databases, or sensitive private repository files to any report.
