import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Where published files go. Step 3 adds S3-compatible and managed targets. */
export interface Target {
  read(path: string): Promise<Buffer | null>;
  write(path: string, data: Buffer): Promise<void>;
  /** Replaces a file only if it still holds `expected` (null: must not exist). */
  swap(path: string, expected: Buffer | null, next: Buffer): Promise<boolean>;
}

const STALE_LOCK_MS = 30_000;

export class FolderTarget implements Target {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  async read(path: string) {
    try {
      return await readFile(join(this.dir, path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async write(path: string, data: Buffer) {
    const file = join(this.dir, path);
    await mkdir(dirname(file), { recursive: true });
    // Rename is atomic, so a visitor never receives a half-written file.
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, data);
    await rename(temporary, file);
  }

  async swap(path: string, expected: Buffer | null, next: Buffer) {
    const lock = join(this.dir, `${path}.lock`);
    await mkdir(dirname(lock), { recursive: true });
    const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
    if (age > STALE_LOCK_MS) await rm(lock, { recursive: true, force: true });
    try {
      await mkdir(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    try {
      const current = await this.read(path);
      const unchanged = expected ? current?.equals(expected) === true : current === null;
      if (unchanged) await this.write(path, next);
      return unchanged;
    } finally {
      await rm(lock, { recursive: true, force: true });
    }
  }
}
