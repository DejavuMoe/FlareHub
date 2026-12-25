# Claude Code Instructions

Follow [AGENTS.md](./AGENTS.md) for all repository rules and verification steps.

## Critical Git Rules

- **Never** add `Co-Authored-By: Claude ... <noreply@anthropic.com>` (or any other AI agent co-author trailer) to commits, squash-merge messages, or pull request descriptions.
- **Never** append `Generated with Claude Code` or similar attribution lines.
- **Keep** any normal human `Co-authored-by:` trailers untouched.
- **Never** pass `--no-verify` to bypass `.githooks/commit-msg`.
