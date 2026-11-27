import { createHash } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLocalBashOperations,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';

const worktreeMessageType = 'pi-worktrees:cwd';

interface Worktree {
  cwd: string;
  branch?: string;
  sourceRef?: string;
}

async function runGit(pi: ExtensionAPI, cwd: string, args: string[]): Promise<string> {
  const result = await pi.exec('git', args, { cwd });
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args[0]} failed.`);
  }
  return result.stdout.replace(/\r?\n$/, '');
}

async function branchRef(pi: ExtensionAPI, cwd: string): Promise<string | undefined> {
  const result = await pi.exec('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd });
  if (result.code === 1) {
    return undefined;
  }
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || 'Could not read the current Git branch.');
  }
  return result.stdout.trim();
}

async function requireWorktreeBranch(pi: ExtensionAPI, worktree: Worktree): Promise<string> {
  if (!worktree.branch) {
    throw new Error('This worktree was created before Pi recorded its branch. Use Git directly.');
  }
  if ((await branchRef(pi, worktree.cwd)) !== `refs/heads/${worktree.branch}`) {
    throw new Error(`Check out ${worktree.branch} in the worktree before running this command.`);
  }
  return worktree.branch;
}

async function directoryExists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isDirectory() ?? false;
}

function slugify(value: string, maxLength: number): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, maxLength)
    .replace(/-$/, '');
}

async function createWorktree(pi: ExtensionAPI, cwd: string, branch: string): Promise<Worktree> {
  const sourceRef = await branchRef(pi, cwd);
  const commonDir = await runGit(pi, cwd, [
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ]);
  const repoPath = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
  const repoSlug = slugify(repoPath, 120) || 'repo';
  const repoHash = createHash('sha256').update(repoPath).digest('hex').slice(0, 8);
  const worktreesDir = join(homedir(), '.pi', 'worktrees');
  const worktreePath = join(worktreesDir, `${repoSlug}-${repoHash}-${branch}`);

  await mkdir(worktreesDir, { recursive: true });
  await runGit(pi, cwd, ['worktree', 'add', '-b', branch, '--', worktreePath, 'HEAD']);
  return { cwd: worktreePath, branch, sourceRef };
}

export default function (pi: ExtensionAPI) {
  let worktrees: Worktree[] = [];
  const redirectedTools = new Set<string>();

  function setToolCwd(cwd: string) {
    const availableTools = new Map(pi.getAllTools().map((tool) => [tool.name, tool.sourceInfo]));
    const settings = pi.getSettings();
    const tools: ToolDefinition<any, any>[] = [
      createReadToolDefinition(cwd, { autoResizeImages: settings.images?.autoResize }),
      createBashToolDefinition(cwd, {
        commandPrefix: settings.shellCommandPrefix,
        shellPath: settings.shellPath,
      }),
      createEditToolDefinition(cwd),
      createWriteToolDefinition(cwd),
      createGrepToolDefinition(cwd),
      createFindToolDefinition(cwd),
      createLsToolDefinition(cwd),
      createPowerShellToolDefinition(cwd),
    ];

    for (const tool of tools) {
      if (availableTools.get(tool.name)?.source !== 'builtin' && !redirectedTools.has(tool.name)) {
        continue;
      }

      pi.registerTool({
        ...tool,
        defaultActive: false,
        execute(id, params, signal, onUpdate, ctx) {
          // Pi's built-in tools prefer the execution context's cwd over the factory default.
          const toolContext = Object.create(ctx, { cwd: { value: cwd } });
          return tool.execute(id, params, signal, onUpdate, toolContext);
        },
      });
      redirectedTools.add(tool.name);
    }
  }

  function applyWorktrees(ctx: ExtensionContext, nextWorktrees: Worktree[]) {
    const cwd = nextWorktrees.at(-1)?.cwd;
    if (cwd || redirectedTools.size > 0) {
      setToolCwd(cwd ?? ctx.cwd);
    }
    worktrees = nextWorktrees;
  }

  async function restoreWorktrees(ctx: ExtensionContext) {
    const restored: Worktree[] = [];
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== 'custom_message' || entry.customType !== worktreeMessageType) {
        continue;
      }

      const details = entry.details;
      if (!details || typeof details !== 'object') {
        continue;
      }
      if ('cwd' in details && typeof details.cwd === 'string') {
        restored.push({
          cwd: details.cwd,
          branch:
            'branch' in details && typeof details.branch === 'string' ? details.branch : undefined,
          sourceRef:
            'sourceRef' in details &&
            typeof details.sourceRef === 'string' &&
            details.sourceRef.startsWith('refs/heads/')
              ? details.sourceRef
              : undefined,
        });
      } else if ('exit' in details && details.exit === true) {
        if ('worktreeCwd' in details && typeof details.worktreeCwd === 'string') {
          const index = restored.findLastIndex((worktree) => worktree.cwd === details.worktreeCwd);
          if (index !== -1) {
            restored.splice(index, 1);
          }
        } else {
          restored.pop();
        }
      }
    }

    const available: Worktree[] = [];
    for (const worktree of restored) {
      if (await directoryExists(worktree.cwd)) {
        available.push(worktree);
      } else {
        ctx.ui.notify(`Worktree is unavailable: ${worktree.cwd}`, 'warning');
      }
    }
    applyWorktrees(ctx, available);
  }

  function recordSwitch(content: string, details: Worktree | { exit: true; worktreeCwd: string }) {
    pi.sendMessage(
      { customType: worktreeMessageType, content, display: true, details },
      { triggerTurn: false },
    );
  }

  pi.on('session_start', (_event, ctx) => restoreWorktrees(ctx));
  pi.on('session_tree', (_event, ctx) => restoreWorktrees(ctx));

  pi.on('before_agent_start', (event) => {
    const cwd = worktrees.at(-1)?.cwd;
    if (cwd) {
      event.systemPromptOptions.cwd = cwd;
    }
  });

  pi.on('user_bash', () => {
    const cwd = worktrees.at(-1)?.cwd;
    if (!cwd) {
      return;
    }

    const local = createLocalBashOperations({ shellPath: pi.getSettings().shellPath });
    return {
      operations: {
        exec: (command, _cwd, options) => local.exec(command, cwd, options),
      },
    };
  });

  pi.registerCommand('worktree-create', {
    description: 'Create and switch tools to a new Git worktree: /worktree-create <name>',
    handler: async (args, ctx) => {
      const branch = slugify(args, 80);
      if (!branch) {
        ctx.ui.notify('Usage: /worktree-create <name containing letters or digits>', 'warning');
        return;
      }

      await ctx.waitForIdle();

      try {
        const worktree = await createWorktree(pi, worktrees.at(-1)?.cwd ?? ctx.cwd, branch);
        applyWorktrees(ctx, [...worktrees, worktree]);
        recordSwitch(
          `Created branch "${branch}". The working directory for Pi’s built-in tools is now ${worktree.cwd}.`,
          worktree,
        );
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
      }
    },
  });

  pi.registerCommand('worktree-exit', {
    description: 'Switch tools back to the previous checkout without removing the worktree',
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();

      const worktree = worktrees.at(-1);
      if (!worktree) {
        ctx.ui.notify('There is no previous checkout to return to.', 'info');
        return;
      }

      const previous = worktrees.slice(0, -1);
      const cwd = previous.at(-1)?.cwd ?? ctx.cwd;
      if (!(await directoryExists(cwd))) {
        ctx.ui.notify(`Cannot return to the previous checkout: ${cwd} is unavailable.`, 'error');
        return;
      }

      applyWorktrees(ctx, previous);
      recordSwitch(`The working directory for Pi’s built-in tools is back to ${cwd}.`, {
        exit: true,
        worktreeCwd: worktree.cwd,
      });
    },
  });

  pi.registerCommand('worktree-cleanup', {
    description:
      'Remove the active worktree and its merged branch, then return to the previous checkout',
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      const worktree = worktrees.at(-1);
      if (!worktree) {
        ctx.ui.notify('There is no active Pi worktree to clean up.', 'info');
        return;
      }

      const previous = worktrees.slice(0, -1);
      const cwd = previous.at(-1)?.cwd ?? ctx.cwd;
      let branch: string;
      try {
        branch = await requireWorktreeBranch(pi, worktree);
        if (!(await directoryExists(cwd))) {
          throw new Error(`Cannot return to the previous checkout: ${cwd} is unavailable.`);
        }
        const base = worktree.sourceRef ?? 'HEAD';
        const merged = await pi.exec(
          'git',
          ['merge-base', '--is-ancestor', `refs/heads/${branch}`, base],
          { cwd },
        );
        if (merged.code === 1) {
          const target = worktree.sourceRef ?? 'the previous checkout’s HEAD';
          throw new Error(`Merge ${branch} into ${target} before cleaning up.`);
        }
        if (merged.code !== 0) {
          throw new Error(merged.stderr.trim() || `Could not check whether ${branch} is merged.`);
        }
        await runGit(pi, cwd, ['worktree', 'remove', '--', worktree.cwd]);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
        return;
      }

      applyWorktrees(ctx, previous);
      let outcome: string;
      try {
        await runGit(pi, cwd, ['branch', '-d', '--', branch]);
        outcome = `Removed the worktree and branch "${branch}".`;
      } catch (error) {
        outcome = `Removed the worktree but kept branch "${branch}".`;
        ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
      }
      recordSwitch(`${outcome} Pi’s built-in tools are back in ${cwd}.`, {
        exit: true,
        worktreeCwd: worktree.cwd,
      });
    },
  });

  pi.registerCommand('worktree-rebase', {
    description: 'Rebase the active worktree onto the local branch it was created from',
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      const worktree = worktrees.at(-1);
      if (!worktree) {
        ctx.ui.notify('There is no active Pi worktree to rebase.', 'info');
        return;
      }

      try {
        const branch = await requireWorktreeBranch(pi, worktree);
        if (!worktree.sourceRef) {
          throw new Error(
            'This worktree was created from a detached HEAD and has no source branch.',
          );
        }
        await runGit(pi, worktree.cwd, [
          'rebase',
          '--no-autostash',
          '--no-update-refs',
          '--',
          worktree.sourceRef,
        ]);
        ctx.ui.notify(
          `Rebased ${branch} onto ${worktree.sourceRef.replace('refs/heads/', '')}.`,
          'info',
        );
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
      }
    },
  });
}
