import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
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
  let worktreeCwd: string | undefined;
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

  function restoreWorktree(ctx: ExtensionContext) {
    const entry = ctx.sessionManager.getBranch().findLast((entry) => {
      return entry.type === 'custom_message' && entry.customType === worktreeMessageType;
    });
    const details = entry?.type === 'custom_message' ? entry.details : undefined;
    worktreeCwd =
      details !== null &&
      typeof details === 'object' &&
      'cwd' in details &&
      typeof details.cwd === 'string'
        ? details.cwd
        : undefined;
    if (worktreeCwd || redirectedTools.size > 0) {
      setToolCwd(worktreeCwd ?? ctx.cwd);
    }
  }

  pi.on('session_start', (_event, ctx) => restoreWorktree(ctx));
  pi.on('session_tree', (_event, ctx) => restoreWorktree(ctx));

  pi.on('before_agent_start', (event) => {
    if (worktreeCwd) {
      event.systemPromptOptions.cwd = worktreeCwd;
    }
  });

  pi.on('user_bash', () => {
    const cwd = worktreeCwd;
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
        const cwd = await createWorktree(pi, worktreeCwd ?? ctx.cwd, branch);
        setToolCwd(cwd);
        worktreeCwd = cwd;
        pi.sendMessage(
          {
            customType: worktreeMessageType,
            content: `Created branch "${branch}". The working directory for Pi’s built-in tools is now ${cwd}.`,
            display: true,
            details: { cwd },
          },
          { triggerTurn: false },
        );
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
      }
    },
  });
}
