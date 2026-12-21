import { createHash, randomUUID } from 'node:crypto';
import { constants, watch } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { documentSchema, issue, settingsSchema, within } from './model.ts';
import type { Profile, SchedulerSettings, SessionDocument } from './model.ts';

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}
const fileKey = (id: string) => createHash('sha256').update(id).digest('hex');
const empty = (): SessionDocument => ({ schemaVersion: 1, schedules: [], executions: [] });

export class Store {
  readonly root: string;
  constructor(readonly profile: Profile) {
    this.root = join(profile.profileDir, 'do-later', profile.runtime);
  }

  #session(id: string): string {
    return join(this.root, 'sessions', `${fileKey(id)}.json`);
  }

  async #directory(path: string): Promise<void> {
    for (const dir of [
      join(this.profile.profileDir, 'do-later'),
      this.root,
      ...(path === this.root ? [] : [path]),
    ]) {
      await mkdir(dir, { mode: 0o700 }).catch(error => {
        if (!hasCode(error, 'EEXIST')) throw error;
      });
      const info = await lstat(dir);
      if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0))
        throw new Error(`pi-do-later needs a private directory: ${dir}`);
    }
  }

  async #read<T>(path: string, decode: (value: unknown) => T, missing: () => T): Promise<T> {
    try {
      if ((await realpath(dirname(path))) !== dirname(path))
        throw new Error('Symlinked store directory');
      const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await file.stat();
        if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0))
          throw new Error('Expected a private regular file');
        return decode(JSON.parse(await file.readFile('utf8')));
      } finally {
        await file.close();
      }
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return missing();
      throw new Error(`Cannot read pi-do-later data at ${path}: ${issue(error)}`, { cause: error });
    }
  }

  async #write(path: string, value: unknown): Promise<void> {
    const temporary = `${path}.${randomUUID()}.tmp`;
    const file = await open(temporary, 'wx', 0o600);
    let moved = false;
    try {
      try {
        await file.writeFile(`${JSON.stringify(value, null, 2)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, path);
      moved = true;
      if (process.platform !== 'win32') {
        const directory = await open(dirname(path), 'r');
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
    } finally {
      if (!moved) await unlink(temporary);
    }
  }

  async #transaction<T>(path: string, operation: () => Promise<T>): Promise<T> {
    await this.#directory(dirname(path));
    const lock = `${path}.lock`;
    for (let tryCount = 0; ; tryCount++) {
      try {
        const fd = await open(lock, 'wx', 0o600);
        await fd.close();
        break;
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
        if (tryCount === 10)
          throw new Error(
            `pi-do-later store is locked: ${lock}. For an orphaned lock, stop all pi-do-later writers before removing only that lock.`,
            { cause: error },
          );
        await sleep(20);
      }
    }
    try {
      return await operation();
    } finally {
      await unlink(lock);
    }
  }

  #decode(path: string, value: unknown): SessionDocument {
    const doc = documentSchema.parse(value);
    for (const { target } of doc.schedules) {
      if (
        target.runtime !== this.profile.runtime ||
        target.profileDir !== this.profile.profileDir ||
        this.#session(target.sessionId) !== path ||
        within(target.cwd, this.root)
      ) {
        throw new Error(
          'Stored schedule does not match its session file or store is inside the project',
        );
      }
    }
    return doc;
  }

  async watchSession(
    id: string,
    change: () => void,
    fail: (error: unknown) => void,
  ): Promise<() => void> {
    const path = this.#session(id);
    await this.#directory(dirname(path));
    const watcher = watch(dirname(path), { persistent: false }, (_event, file) => {
      if (file === null || join(dirname(path), file) === path) change();
    });
    watcher.on('error', fail);
    return () => watcher.close();
  }

  read(id: string): Promise<SessionDocument> {
    const path = this.#session(id);
    return this.#read(path, value => this.#decode(path, value), empty);
  }

  update<T>(
    id: string,
    change: (doc: SessionDocument) => { value: T; changed: boolean },
  ): Promise<T> {
    const path = this.#session(id);
    return this.#transaction(path, async () => {
      const doc = await this.read(id);
      const { value, changed } = change(doc);
      if (changed) await this.#write(path, this.#decode(path, doc));
      return value;
    });
  }

  async list(): Promise<SessionDocument[]> {
    const dir = join(this.root, 'sessions');
    let files: string[];
    try {
      if ((await realpath(dir)) !== dir) throw new Error('Symlinked store directory');
      files = await readdir(dir);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return [];
      throw error;
    }
    return Promise.all(
      files
        .filter(file => /^[a-f0-9]{64}\.json$/.test(file))
        .map(file => {
          const path = join(dir, file);
          return this.#read(path, value => this.#decode(path, value), empty);
        }),
    );
  }

  settings(): Promise<SchedulerSettings> {
    return this.#read(join(this.root, 'settings.json'), settingsSchema.parse, () => ({
      schemaVersion: 1,
    }));
  }

  updateSettings(
    change: (settings: SchedulerSettings) => SchedulerSettings,
  ): Promise<SchedulerSettings> {
    const path = join(this.root, 'settings.json');
    return this.#transaction(path, async () => {
      const current = await this.settings();
      const next = settingsSchema.parse(change(current));
      await this.#write(path, next);
      return next;
    });
  }

  setZone(defaultTimeZone: string): Promise<SchedulerSettings> {
    return this.updateSettings(settings => ({ ...settings, defaultTimeZone }));
  }

  setConfirmation(confirmBeforeSave: boolean): Promise<SchedulerSettings> {
    return this.updateSettings(settings => ({ ...settings, confirmBeforeSave }));
  }
}
