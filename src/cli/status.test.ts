import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveArenaPaths } from '../config/load';
import type { ArenaPaths, ArenaSnapshot } from '../domain/types';
import { ArenaIpcClient } from '../ipc/client';
import { ArenaIpcServer } from '../ipc/server';
import { writeSessionFile } from '../ipc/session-file';
import { clearArenaResult, readArenaStatus, writeArenaResult } from './status';

describe('arena status', () => {
  let paths: ArenaPaths;
  let snapshot: ArenaSnapshot;

  beforeEach(async () => {
    const gitRoot = await mkdtemp(path.join(os.tmpdir(), 'arena-result-'));
    paths = resolveArenaPaths(gitRoot, 'demo');
    await mkdir(paths.arenaDir, { recursive: true });
    snapshot = { gitRoot, startedAt: new Date().toISOString(), headless: true, agents: [] };
    snapshot.agents.push({
      name: 'alpha', provider: 'fake', model: 'test', branch: 'v/alpha',
      worktreePath: path.join(paths.worktreeDir, 'missing'),
      status: 'completed', elapsedMs: 1234, exitCode: 0, completionReason: 'process_exit',
      checksPerformed: 1, interactive: false,
      terminal: {
        cols: 80, rows: 1, scrollback: 100, lines: ['done'],
        cursor: { row: 0, col: 4, visible: true }, version: 1
      }
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(paths.gitRoot, { recursive: true, force: true });
  });

  it('retains output without reporting a live PID or a parent repo commit for a missing worktree', async () => {
    const cwd = paths.gitRoot;
    execFileSync('git', ['init', '-q'], { cwd });
    execFileSync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'outer', '--allow-empty'
    ], { cwd });
    const agent = snapshot.agents[0]!;
    await mkdir(agent.worktreePath, { recursive: true });
    agent.interactive = true;
    agent.pid = 123;
    await writeArenaResult(paths.arenaDir, snapshot);
    const result = await readArenaStatus(paths);
    expect(result?.agents[0]).toMatchObject({
      status: 'completed', elapsedMs: 1234, exitCode: 0, completionReason: 'process_exit',
      terminal: { lines: ['done'] }, interactive: false
    });
    expect(result?.agents[0]).not.toHaveProperty('pid');
    expect(result?.agents[0]).not.toHaveProperty('headCommit');
  });

  it('prefers a live session and falls back to the saved result if the server exits', async () => {
    await writeArenaResult(paths.arenaDir, snapshot);
    const live = { ...snapshot, headless: false };
    const server = new ArenaIpcServer({
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      snapshotProvider: () => ({ type: 'snapshot', snapshot: live }),
      onMessage: vi.fn()
    });
    const port = await server.listen();
    try {
      await writeSessionFile(paths.sessionFilePath, {
        port, pid: process.pid, startedAt: live.startedAt, gitRoot: paths.gitRoot, variants: []
      });
      expect(await readArenaStatus(paths)).toEqual(live);
    } finally {
      await server.close();
    }

    vi.spyOn(ArenaIpcClient.prototype, 'connect').mockRejectedValue(new Error('connection closed'));
    expect(await readArenaStatus(paths)).toEqual(snapshot);
    await clearArenaResult(paths.arenaDir);
    await expect(readArenaStatus(paths)).rejects.toThrow('connection closed');
  });

  it('uses the saved result if the session file is truncated', async () => {
    await writeArenaResult(paths.arenaDir, snapshot);
    await writeFile(paths.sessionFilePath, '{');
    expect(await readArenaStatus(paths)).toEqual(snapshot);
  });

  it('rejects incomplete or unfinished results instead of reporting them as final', async () => {
    for (const invalid of [
      null,
      {},
      { ...snapshot, agents: [] },
      { ...snapshot, agents: [{}] },
      { ...snapshot, agents: [{ ...snapshot.agents[0], status: 'running' }] }
    ]) {
      await writeFile(path.join(paths.arenaDir, 'arena-result.json'), JSON.stringify(invalid));
      await expect(readArenaStatus(paths)).rejects.toThrow('arena-result.json');
    }
  });

  it('distinguishes a missing result from an unreadable one', async () => {
    expect(await readArenaStatus(paths)).toBeUndefined();
    await writeFile(path.join(paths.arenaDir, 'arena-result.json'), '{');
    await expect(readArenaStatus(paths)).rejects.toThrow(SyntaxError);
  });
});
