import { mkdir, readdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MB = 1024 * 1024;
const MAX_FILE = 100 * MB;
const MAX_TOTAL = 300 * MB;
const READABLE = /\.(pdf|jpe?g|png|webp|avif|gif|tiff?|svg)$/i;

export interface InputFile { path: string; bytes: Uint8Array }

function isInside(folder: string, target: string): boolean {
  const rel = path.relative(folder, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * The only door to the disk. The paths come from a language model, which may have read them in a
 * hostile document: nothing outside the folders chosen by the user can be read or written.
 */
export class Folders {
  /** Each folder as the user wrote it, and with its links resolved. */
  private constructor(private readonly roots: { given: string; real: string }[]) {}

  static async open(args: string[]): Promise<Folders> {
    const roots = [];
    for (const arg of args) {
      const given = path.resolve(expandHome(arg));
      try {
        if (!(await stat(given)).isDirectory()) throw new Error('not a folder');
        roots.push({ given, real: await realpath(given) });
      } catch {
        console.error(`pourlepeuple-mcp: this folder cannot be opened and is ignored: ${given}`);
      }
    }
    return new Folders(roots);
  }

  list(): string[] {
    return this.roots.map((r) => r.given);
  }

  private outside(target: string): Error {
    return new Error(`"${target}" is outside the allowed folders: ${this.list().join(', ')}`);
  }

  /** Checked on the text alone, BEFORE touching the disk: opening \\server\share would already send the Windows login. */
  private absolute(target: string): string {
    const first = this.roots[0];
    if (!first) throw new Error('No folder is allowed yet. Add one or more folder paths after "pourlepeuple-mcp" in the configuration of the MCP server.');
    const full = path.resolve(first.given, expandHome(target));
    if (!this.roots.some((r) => isInside(r.given, full) || isInside(r.real, full))) throw this.outside(target);
    return full;
  }

  /** Follows links, then checks again: a link inside the folder may point elsewhere. */
  private async existing(target: string): Promise<string> {
    const full = this.absolute(target);
    let real: string;
    try {
      real = await realpath(full);
    } catch {
      throw new Error(`File not found: ${full}`);
    }
    if (!this.roots.some((r) => isInside(r.real, real))) throw this.outside(target);
    return real;
  }

  async read(targets: string[]): Promise<InputFile[]> {
    const files: InputFile[] = [];
    let total = 0;
    for (const target of targets) {
      const file = await this.existing(target);
      const info = await stat(file);
      if (!info.isFile()) throw new Error(`Not a file: ${file}`);
      if (info.size === 0) throw new Error(`This file is empty: ${file}`);
      total += info.size;
      if (info.size > MAX_FILE) throw new Error(`This file is larger than ${MAX_FILE / MB} MB: ${file}`);
      if (total > MAX_TOTAL) throw new Error(`These files are larger than ${MAX_TOTAL / MB} MB together. Use fewer files at a time.`);
      files.push({ path: file, bytes: new Uint8Array(await readFile(file)) });
    }
    return files;
  }

  async entries(folder?: string): Promise<{ path: string; type: 'file' | 'folder'; size_bytes?: number }[]> {
    if (folder === undefined && this.roots.length > 1) return this.roots.map((r) => ({ path: r.given, type: 'folder' as const }));
    const dir = await this.existing(folder ?? '.');
    if (!(await stat(dir)).isDirectory()) throw new Error(`Not a folder: ${dir}`);
    const found = (await readdir(dir, { withFileTypes: true })).filter((e) => !e.name.startsWith('.'));
    const byName = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });
    const names = (keep: (e: (typeof found)[number]) => boolean) => found.filter(keep).map((e) => e.name).sort(byName);
    const folders = names((e) => e.isDirectory()).map((name) => ({ path: path.join(dir, name), type: 'folder' as const }));
    const files = [];
    for (const name of names((e) => e.isFile() && READABLE.test(e.name))) {
      const file = path.join(dir, name);
      files.push({ path: file, type: 'file' as const, size_bytes: (await stat(file)).size });
    }
    return [...folders, ...files];
  }

  /**
   * Writes new files, never over an existing one ("wx" also refuses a link placed there).
   *
   * `output` is the name asked by the caller; without it, the files go to `folder`, under a free name.
   */
  async write(output: string | undefined, folder: string | undefined, parts: { name: string; bytes: Uint8Array }[]): Promise<string[]> {
    const written: string[] = [];
    try {
      for (const { name, bytes } of parts) {
        const ext = path.extname(name);
        let dir: string;
        let stem = path.basename(name, ext);
        if (output === undefined) {
          dir = await this.existing(folder ?? '.');
        } else {
          const full = this.absolute(output);
          const asked = path.extname(full).toLowerCase();
          if (asked && asked !== ext) throw new Error(`The output name must end with ${ext}, not ${asked}.`);
          stem = path.basename(full, path.extname(full));
          dir = await this.existing(path.dirname(full));
        }
        // On Windows, "a.txt:b.pdf" writes a hidden stream inside a.txt.
        if (/[<>:"|?*\u0000-\u001f]/.test(stem)) throw new Error(`This output name has characters that are not allowed: ${stem}`);
        written.push(await this.create(dir, stem, ext, bytes, output === undefined));
      }
    } catch (error) {
      await Promise.all(written.map((file) => unlink(file).catch(() => undefined)));
      throw error;
    }
    return written;
  }

  private async create(dir: string, stem: string, ext: string, bytes: Uint8Array, mayRename: boolean): Promise<string> {
    for (let i = 1; i <= 1000; i += 1) {
      const file = path.join(dir, `${stem}${i > 1 ? `-${i}` : ''}${ext}`);
      try {
        await writeFile(file, bytes, { flag: 'wx' });
        return file;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error(`Cannot write ${file}: ${(error as Error).message}`);
        if (!mayRename) throw new Error(`This file already exists and is never overwritten: ${file}. Choose another output name.`);
      }
    }
    throw new Error(`Too many files named ${stem} in ${dir}. Give an output name.`);
  }

  /** Folder for a set of results: the one asked, created if only its last part is missing, or the one of the source. */
  async folderFor(asked: string | undefined, source: string): Promise<string> {
    if (asked === undefined) return path.dirname(source);
    const full = this.absolute(asked);
    if (!this.roots.some((r) => full === r.given || full === r.real)) {
      const parent = await this.existing(path.dirname(full));
      await mkdir(path.join(parent, path.basename(full))).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw new Error(`Cannot create the folder ${full}: ${error.message}`);
      });
    }
    return this.existing(asked);
  }
}

function expandHome(target: string): string {
  return target === '~' || target.startsWith('~/') || target.startsWith('~\\') ? path.join(os.homedir(), target.slice(1)) : target;
}
