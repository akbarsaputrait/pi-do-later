import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import type { ScheduledPrompt } from '../src/model.ts';

test('serializes writers across instances and preserves corrupt files', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-store-')));
  try {
    const target = {
      runtime: 'pi' as const,
      profileDir,
      sessionId: 'session/with unsafe path',
      cwd: '/project',
    };
    const stores = [new Store(target), new Store(target)];
    const job: ScheduledPrompt = {
      id: randomUUID(),
      target,
      state: 'enabled',
      schedule: { kind: 'once', at: 123 },
      revision: 0,
      prompt: 'Check status',
      createdAt: 1,
      updatedAt: 1,
      nextRunAt: 123,
    };
    await Promise.all(
      stores.map(store =>
        store.update(target.sessionId, doc => {
          doc.schedules.push({ ...job, id: randomUUID() });
          return { value: undefined, changed: true };
        }),
      ),
    );
    const store = new Store(target);
    expect((await store.read(target.sessionId)).schedules).toHaveLength(2);
    expect(
      (await new Store({ ...target, runtime: 'omp' }).read(target.sessionId)).schedules,
    ).toHaveLength(0);
    const dir = join(store.root, 'sessions');
    const [file] = await readdir(dir);
    if (!file) throw new Error('Missing session data');
    const path = join(dir, file);
    await writeFile(path, '{"schemaVersion":2}');
    await expect(
      store.update(target.sessionId, () => ({ changed: true, value: undefined })),
    ).rejects.toThrow('Cannot read pi-do-later data');
    expect(await readFile(path, 'utf8')).toBe('{"schemaVersion":2}');
    await writeFile(`${path}.lock`, '', { mode: 0o600 });
    await expect(
      store.update(target.sessionId, () => ({ changed: true, value: undefined })),
    ).rejects.toThrow('orphaned lock');
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('settings preserve time zone and confirmation preference together', async () => {
  const profileDir = await realpath(await mkdtemp(join(tmpdir(), 'do-later-settings-')));
  const store = new Store({ runtime: 'pi', profileDir });
  try {
    expect(await store.settings()).toEqual({ schemaVersion: 1 });
    await store.setZone('Asia/Jakarta');
    await store.setConfirmation(false);
    expect(await store.settings()).toEqual({
      schemaVersion: 1,
      defaultTimeZone: 'Asia/Jakarta',
      confirmBeforeSave: false,
    });
    await store.setZone('UTC');
    expect(await store.settings()).toEqual({
      schemaVersion: 1,
      defaultTimeZone: 'UTC',
      confirmBeforeSave: false,
    });
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});
