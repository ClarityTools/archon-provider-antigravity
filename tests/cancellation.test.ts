import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageChunk } from '@archon/provider-contract';
import { AntigravityProvider } from '../src/provider';

const FAKE_AGY = join(import.meta.dir, 'fake-agy-acp.ts');

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('Real descendant-process cancellation', () => {
  test('aborting a live turn kills descendant process group and never emits settled', async () => {
    const pidFile = join(tmpdir(), `agy-cancel-descendant-${Date.now()}.pid`);
    const provider = new AntigravityProvider({ binaryPathOverride: FAKE_AGY });
    const ac = new AbortController();

    const chunks: MessageChunk[] = [];
    const runPromise = (async () => {
      for await (const c of provider.sendQuery('Hang with child', process.cwd(), undefined, {
        abortSignal: ac.signal,
        env: {
          FAKE_AGY_SCENARIO: 'cancel-descendant',
          FAKE_DESCENDANT_PID_FILE: pidFile,
        },
      })) {
        chunks.push(c);
      }
    })();

    // Wait for descendant PID file to be written
    const deadline = Date.now() + 5000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25));
    }
    expect(existsSync(pidFile)).toBe(true);
    const descendantPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);
    expect(isPidAlive(descendantPid)).toBe(true);

    ac.abort();
    await runPromise;

    // Wait briefly for OS process cleanup
    const cleanDeadline = Date.now() + 2500;
    while (isPidAlive(descendantPid) && Date.now() < cleanDeadline) {
      await new Promise(r => setTimeout(r, 25));
    }

    try {
      unlinkSync(pidFile);
    } catch {
      // ignore
    }

    expect(isPidAlive(descendantPid)).toBe(false);
    expect(chunks.some(c => c.type === 'settled')).toBe(false);
  });
});
