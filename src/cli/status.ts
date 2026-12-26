import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ArenaPaths, ArenaSnapshot } from '../domain/types';
import { NodeCommandRunner } from '../git/command-runner';
import { ArenaIpcClient } from '../ipc/client';
import { readSessionFile } from '../ipc/session-file';
import { readJsonFile } from '../utils/files';

const resultPath = (arenaDir: string): string => path.join(arenaDir, 'arena-result.json');

export const clearArenaResult = async (arenaDir: string): Promise<void> => {
  await rm(resultPath(arenaDir), { force: true });
};

export const writeArenaResult = async (arenaDir: string, snapshot: ArenaSnapshot): Promise<void> => {
  const runner = new NodeCommandRunner();
  const agents = await Promise.all(snapshot.agents.map(async (agent) => {
    // A missing worktree .git must not resolve to the parent repository's HEAD.
    const head = await runner.run('git', ['-C', agent.worktreePath, '--git-dir=.git', 'rev-parse', '--verify', 'HEAD'])
      .catch(() => undefined);
    return {
      ...agent,
      pid: undefined,
      interactive: false,
      headCommit: head?.exitCode === 0 ? head.stdout.trim() : undefined
    };
  }));

  // A status request racing shutdown must never see a partly written snapshot.
  const file = resultPath(arenaDir);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify({ ...snapshot, agents })}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
};

const optional = async <T>(read: Promise<T>): Promise<T | undefined> => {
  try {
    return await read;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
};

const resultSchema = z.object({
  gitRoot: z.string(), startedAt: z.string(), headless: z.boolean(),
  agents: z.array(z.object({
    name: z.string(), provider: z.string(), model: z.string(),
    branch: z.string(), worktreePath: z.string(), headCommit: z.string().optional(),
    status: z.enum(['completed', 'failed', 'killed']),
    elapsedMs: z.number(), checksPerformed: z.number(), interactive: z.literal(false),
    startedAt: z.string().optional(), completedAt: z.string().optional(),
    exitCode: z.number().optional(), completionReason: z.string().optional(), error: z.string().optional(),
    terminal: z.object({
      cols: z.number(), rows: z.number(), scrollback: z.number(), lines: z.array(z.string()),
      cursor: z.object({ row: z.number(), col: z.number(), visible: z.boolean() }),
      version: z.number()
    })
  })).min(1)
});

const readArenaResult = async (arenaDir: string): Promise<ArenaSnapshot | undefined> => {
  const file = resultPath(arenaDir);
  const value = await optional(readJsonFile<unknown>(file));
  if (value === undefined) return undefined;
  const parsed = resultSchema.safeParse(value);
  if (!parsed.success) throw new Error(`Invalid final snapshot at ${file}.`);
  return parsed.data;
};

export const readArenaStatus = async (paths: ArenaPaths): Promise<ArenaSnapshot | undefined> => {
  const client = new ArenaIpcClient();
  try {
    const session = await optional(readSessionFile(paths.sessionFilePath));
    if (session !== undefined) {
      if (!Number.isInteger(session?.port) || session.port < 1 || session.port > 65535) {
        throw new Error(`Invalid session port at ${paths.sessionFilePath}.`);
      }
      return (await client.connect(session.port, '127.0.0.1', 'controller')).snapshot;
    }
  } catch (error) {
    // The session file or IPC connection may disappear during shutdown.
    const result = await readArenaResult(paths.arenaDir);
    if (result) return result;
    throw error;
  } finally {
    client.close();
  }
  return readArenaResult(paths.arenaDir);
};
