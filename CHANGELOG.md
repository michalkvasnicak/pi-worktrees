# Changelog

## [0.1.0]

- `/worktree-create <name>` creates a branch and worktree under `~/.pi/worktrees/` and switches Pi's built-in tools and `!` shell commands to it without starting a model turn.
- `/worktree-exit` returns to the previous checkout without removing the worktree. Worktree selection is restored on reload and when navigating the session with `/tree`.
- `/worktree-rebase` rebases the active worktree onto its original local branch without fetching.
- `/worktree-cleanup` removes the active worktree and its merged branch, then returns to the previous checkout. It does not force removal or branch deletion.
