import { mkdir, open, readdir, readFile, readlink, realpath, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MB = 1024 * 1024;
const MAX_FILE = 100 * MB;
const MAX_TOTAL = 300 * MB;
const READABLE = /\.(pdf|jpe?g|png|webp|avif|gif|tiff?|svg)$/i;

export interface InputFile { path: string; bytes: Uint8Array }
export interface Destination { dir: string; stem: string; ext: string }

/** The same names are refused everywhere, so that a file made on one computer can be used on the others. */
function checkName(name: string): void {
  // On Windows, "a.txt:b.pdf" writes a hidden stream inside a.txt, and a file named "nul.pdf" cannot be deleted.
  if (/[<>:"|?*\u0000-\u001f]|[. ]$/.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) throw new Error(`This output name is not allowed: "${name}". Choose another one.`);
}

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
    await this.checkLinks(full, target);
    let real: string;
    try {
      real = await realpath(full);
    } catch {
      throw new Error(`File not found: ${full}`);
    }
    if (!this.roots.some((r) => isInside(r.real, real))) throw this.outside(target);
    return real;
  }

  /** Reads where each link leads BEFORE following it: a link may lead to \\server\share. */
  private async checkLinks(full: string, target: string): Promise<void> {
    let todo = full;
    for (let links = 0; links <= 20; links += 1) {
      const root = this.roots.flatMap((r) => [r.real, r.given]).find((r) => isInside(r, todo));
      if (root === undefined) throw this.outside(target);
      const parts = path.relative(root, todo).split(path.sep);
      let at = root;
      let next: string | undefined;
      for (const [i, part] of parts.entries()) {
        at = path.join(at, part);
        const link = await readlink(at).catch(() => undefined);
        if (link === undefined || at === root) continue;
        next = path.resolve(path.dirname(at), link, ...parts.slice(i + 1));
        break;
      }
      if (next === undefined) return;
      todo = next;
    }
    throw new Error(`Too many links: ${full}`);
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

  /** Where the caller asks to write: checked, but nothing is created yet. */
  async destination(output: string, ext: string): Promise<Destination> {
    const full = this.absolute(output);
    let asked = path.extname(full);
    // "report v1.2" has no extension: ".2" is a part of the name.
    if (!/^\.[a-z][a-z0-9]*$/i.test(asked)) asked = '';
    if (asked && asked.toLowerCase().replace('.jpeg', '.jpg') !== ext) throw new Error(`The output name must end with ${ext}, not ${asked}.`);
    checkName(path.basename(full));
    return { dir: await this.existing(path.dirname(full)), stem: path.basename(full, asked), ext: asked || ext };
  }

  /** Writes new files, never over an existing one: where the caller asked, or in `folder` under a free name. */
  async write(output: Destination | undefined, folder: string | undefined, parts: { name: string; bytes: Uint8Array }[]): Promise<string[]> {
    const written: string[] = [];
    try {
      const dir = output?.dir ?? await this.existing(folder ?? '.');
      for (const { name, bytes } of parts) {
        const ext = path.extname(name);
        written.push(await this.create(output ?? { dir, stem: path.basename(name, ext), ext }, bytes, output === undefined));
      }
    } catch (error) {
      await Promise.all(written.map((file) => unlink(file).catch(() => undefined)));
      throw error;
    }
    return written;
  }

  private async create({ dir, stem, ext }: Destination, bytes: Uint8Array, mayRename: boolean): Promise<string> {
    for (let i = 1; i <= 1000; i += 1) {
      const file = path.join(dir, `${stem}${i > 1 ? `-${i}` : ''}${ext}`);
      let handle;
      try {
        // "wx" refuses an existing file, and also a link placed there.
        handle = await open(file, 'wx');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error(`Cannot write ${file}: ${(error as Error).message}`);
        if (!mayRename) throw new Error(`This file already exists and is never overwritten: ${file}. Choose another output name.`);
        continue;
      }
      try {
        await handle.writeFile(bytes);
        await handle.close();
        return file;
      } catch (error) {
        // A full disk would leave half a file.
        await handle.close().catch(() => undefined);
        await unlink(file).catch(() => undefined);
        throw new Error(`Cannot write ${file}: ${(error as Error).message}`);
      }
    }
    throw new Error(`Too many files named ${stem} in ${dir}. Give an output name.`);
  }

  private isRoot(full: string): boolean {
    return this.roots.some((r) => path.relative(r.given, full) === '' || path.relative(r.real, full) === '');
  }

  checkFolder(asked: string): void {
    const full = this.absolute(asked);
    // path.resolve drops a final dot or space on some systems: the name is checked as it was written.
    if (!this.isRoot(full)) for (const name of [path.basename(asked), path.basename(full)]) if (name !== '.' && name !== '..') checkName(name);
  }

  /** Folder for a set of results: the one asked, created if only its last part is missing, or the one of the source. */
  async folderFor(asked: string | undefined, source: string): Promise<string> {
    if (asked === undefined) return path.dirname(source);
    const full = this.absolute(asked);
    if (!this.isRoot(full)) {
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
