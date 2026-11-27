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

function slugify(value: string, maxLength: number): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, maxLength)
    .replace(/-$/, '');
}

async function createWorktree(pi: ExtensionAPI, cwd: string, branch: string): Promise<string> {
  const gitDir = await pi.exec('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
  });
  if (gitDir.code !== 0) {
    throw new Error(gitDir.stderr.trim() || 'Could not find the Git repository.');
  }

  const commonDir = gitDir.stdout.replace(/\r?\n$/, '');
  const repoPath = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
  const repoSlug = slugify(repoPath, 120) || 'repo';
  const repoHash = createHash('sha256').update(repoPath).digest('hex').slice(0, 8);
  const worktreesDir = join(homedir(), '.pi', 'worktrees');
  const worktreePath = join(worktreesDir, `${repoSlug}-${repoHash}-${branch}`);

  await mkdir(worktreesDir, { recursive: true });
  const result = await pi.exec(
    'git',
    ['worktree', 'add', '-b', branch, '--', worktreePath, 'HEAD'],
    {
      cwd,
    },
  );
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || 'Git could not create the worktree.');
  }

  return worktreePath;
}

export default function (pi: ExtensionAPI) {
  let worktrees: string[] = [];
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

  function applyWorktrees(ctx: ExtensionContext, nextWorktrees: string[]) {
    const cwd = nextWorktrees.at(-1);
    if (cwd || redirectedTools.size > 0) {
      setToolCwd(cwd ?? ctx.cwd);
    }
    worktrees = nextWorktrees;
  }

  function restoreWorktrees(ctx: ExtensionContext) {
    const restored: string[] = [];
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== 'custom_message' || entry.customType !== worktreeMessageType) {
        continue;
      }

      const details = entry.details;
      if (!details || typeof details !== 'object') {
        continue;
      }
      if ('cwd' in details && typeof details.cwd === 'string') {
        restored.push(details.cwd);
      } else if ('exit' in details && details.exit === true) {
        restored.pop();
      }
    }
    applyWorktrees(ctx, restored);
  }

  function recordSwitch(content: string, details: { cwd: string } | { exit: true }) {
    pi.sendMessage(
      { customType: worktreeMessageType, content, display: true, details },
      { triggerTurn: false },
    );
  }

  pi.on('session_start', (_event, ctx) => restoreWorktrees(ctx));
  pi.on('session_tree', (_event, ctx) => restoreWorktrees(ctx));

  pi.on('before_agent_start', (event) => {
    const cwd = worktrees.at(-1);
    if (cwd) {
      event.systemPromptOptions.cwd = cwd;
    }
  });

  pi.on('user_bash', () => {
    const cwd = worktrees.at(-1);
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
        const cwd = await createWorktree(pi, worktrees.at(-1) ?? ctx.cwd, branch);
        applyWorktrees(ctx, [...worktrees, cwd]);
        recordSwitch(
          `Created branch "${branch}". The working directory for Pi’s built-in tools is now ${cwd}.`,
          { cwd },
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

      if (worktrees.length === 0) {
        ctx.ui.notify('There is no previous checkout to return to.', 'info');
        return;
      }

      const previous = worktrees.slice(0, -1);
      const cwd = previous.at(-1) ?? ctx.cwd;
      const directory = await stat(cwd).catch(() => undefined);
      if (!directory?.isDirectory()) {
        ctx.ui.notify(`Cannot return to the previous checkout: ${cwd} is unavailable.`, 'error');
        return;
      }

      applyWorktrees(ctx, previous);
      recordSwitch(`The working directory for Pi’s built-in tools is back to ${cwd}.`, {
        exit: true,
      });
    },
  });
}
