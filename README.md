# pi-worktrees

Create a Git worktree and switch Pi's built-in tools to it without leaving the current conversation.

Install from this checkout with `pi install /absolute/path/to/pi-worktrees`, or try it for one invocation with `pi -e /absolute/path/to/pi-worktrees/extension.ts`.

From a Pi session in a Git repository, run:

```text
/worktree-create update docs
```

This creates the `update-docs` branch from the current `HEAD` and checks it out under `~/.pi/worktrees/`. Uncommitted changes stay in the original checkout. Pi records the new tool directory in the conversation without starting a model turn.

Run `/worktree-exit` to switch back to the previous checkout without removing the worktree or starting a model turn. If you created several worktrees in succession, each exit goes back one checkout.

Pi's built-in tools and `!` shell commands use the selected checkout. The session's original directory still controls project settings, `@path` references, and third-party tools.
