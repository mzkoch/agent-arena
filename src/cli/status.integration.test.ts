import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);

it('keeps the final outcome after launch and clears it even when clean keeps the config', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'arena-status-'));
  const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
  const run = (...args: string[]) =>
    exec(process.execPath, ['--import', import.meta.resolve('tsx'), cli, ...args], { cwd });
  const status = async (): Promise<unknown> => JSON.parse((await run('status', 'demo')).stdout) as unknown;
  try {
    await exec('git', ['init', '-q', '-b', 'main'], { cwd });
    await exec('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'initial', '--allow-empty'
    ], { cwd });
    const head = (await exec('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim();
    const dir = path.join(cwd, '.arena', 'demo');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'requirements.md'), 'Offline fixture');
    await writeFile(path.join(dir, 'arena.json'), JSON.stringify({
      providers: {
        fixture: { command: 'arena-intentionally-missing-provider', promptDelivery: 'positional', exitCommand: '/quit' }
      },
      variants: [{ name: 'alpha', provider: 'fixture', model: 'fake', techStack: 'TS', designPhilosophy: 'test' }]
    }));

    await run('launch', 'demo', '--headless');
    expect(await status()).toMatchObject({
      headless: true,
      agents: [{ name: 'alpha', status: 'failed', completionReason: 'launch_error', exitCode: 1, headCommit: head }]
    });
    await run('clean', 'demo', '--keep-config', '--keep-remote', '--force');
    expect(await status()).toMatchObject({ agents: [{ name: 'alpha', status: 'pending' }] });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 30_000);
