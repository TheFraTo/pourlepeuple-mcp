import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import jsQR from 'jsqr';
import { decodePDFRawStream, degrees, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFString, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// On Windows, the cache of sharp keeps files open and prevents their removal.
sharp.cache(false);

// Every test talks to the built server over stdio, exactly as Claude or Codex would.
const work = path.resolve('.work/test');
const docs = path.join(work, 'docs');
const secret = path.join(work, 'secret');
let client: Client;

async function connect(...args: string[]): Promise<Client> {
  const c = new Client({ name: 'test', version: '1.0.0' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: ['dist/index.js', ...args], stderr: 'ignore' }));
  return c;
}

type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: any };
async function raw(name: string, args: object, c = client): Promise<Result> {
  return (await c.callTool({ name, arguments: args as Record<string, unknown> })) as unknown as Result;
}
async function call(name: string, args: object): Promise<any> {
  const r = await raw(name, args);
  if (r.isError) throw new Error(r.content[0]!.text);
  return r.structuredContent;
}
async function refused(name: string, args: object, c = client): Promise<string> {
  const r = await raw(name, args, c);
  expect(r.isError, JSON.stringify(r)).toBe(true);
  return r.content[0]!.text;
}

async function makePdf(name: string, pages: string[], edit?: (doc: PDFDocument) => void | Promise<void>): Promise<string> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) doc.addPage([400, 600]).drawText(text, { x: 50, y: 500, size: 20, font });
  await edit?.(doc);
  const file = path.join(docs, name);
  await writeFile(file, await doc.save({ useObjectStreams: false }));
  return file;
}
const load = async (file: string) => PDFDocument.load(await readFile(file), { updateMetadata: false });
async function texts(file: string): Promise<string[]> {
  return (await call('pdf_extract_text', { file })).pages.map((p: { text: string }) => p.text.trim());
}
/** Everything written in a PDF, compressed parts and coded texts included. */
async function everything(file: string): Promise<string> {
  const doc = await load(file);
  const streams = doc.context.enumerateIndirectObjects().map(([, o]) => {
    if (!(o instanceof PDFRawStream)) return '';
    try { return Buffer.from(decodePDFRawStream(o).decode()).toString('latin1'); } catch { return ''; }
  });
  const all = [Buffer.from(await doc.save({ useObjectStreams: false })).toString('latin1'), ...streams].join('\n');
  return all.replace(/<([0-9A-F]+)>/gi, (_, hex) => Buffer.from(hex, 'hex').toString('latin1').replaceAll('\0', ''));
}
const n = (name: string) => PDFName.of(name);
const noise = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 60 } } });

beforeAll(async () => {
  await rm(work, { recursive: true, force: true });
  await mkdir(docs, { recursive: true });
  await mkdir(secret);
  client = await connect(docs);
});
beforeEach(async () => {
  for (const f of await readdir(docs)) await rm(path.join(docs, f), { recursive: true, force: true });
});
afterAll(async () => {
  await client?.close();
  await rm(work, { recursive: true, force: true });
});

describe('server', () => {
  it('announces its tools, and none of them is destructive or reaches the network', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'image_convert', 'image_info', 'images_to_pdf', 'list_files', 'pdf_add_page_numbers', 'pdf_extract_pages', 'pdf_extract_text',
      'pdf_fill_form', 'pdf_info', 'pdf_merge', 'pdf_remove_metadata', 'pdf_rotate', 'pdf_split', 'pdf_watermark', 'qr_create',
    ]);
    for (const t of tools) {
      expect(t.description, t.name).toBeTruthy();
      expect(t.annotations, t.name).toMatchObject({ destructiveHint: false, openWorldHint: false });
    }
  });

  it('starts without a folder, then says how to give it one', async () => {
    const c = await connect();
    expect((await c.listTools()).tools.length).toBeGreaterThan(0);
    expect(await refused('list_files', {}, c)).toMatch(/folder/i);
    await c.close();
  });
});

describe('access to files', () => {
  it('refuses to read outside the allowed folder, by any path', async () => {
    await writeFile(path.join(secret, 's.pdf'), await readFile(await makePdf('a.pdf', ['hidden'])));
    const tries = [path.join(secret, 's.pdf'), '../secret/s.pdf', 'x/../../secret/s.pdf', `${docs}-other/s.pdf`, '//203.0.113.1/share/s.pdf'];
    // Outside Windows, backslashes are ordinary characters in a file name.
    if (process.platform === 'win32') tries.push('\\\\203.0.113.1\\share\\s.pdf');
    // "outside", never "not found": the disk and the network must not even be asked.
    for (const file of [...tries, '../secret/none.pdf']) expect(await refused('pdf_info', { file }), file).toMatch(/outside/i);
  });

  it('refuses to go outside through a link, for reading and for writing', async () => {
    await makePdf('a.pdf', ['one']);
    await writeFile(path.join(secret, 's.pdf'), await readFile(path.join(docs, 'a.pdf')));
    await symlink(secret, path.join(docs, 'link'), 'junction');
    expect(await refused('pdf_info', { file: 'link/s.pdf' })).toMatch(/outside/i);
    expect(await refused('list_files', { folder: 'link' })).toMatch(/outside/i);
    expect(await refused('pdf_rotate', { file: 'a.pdf', angle: 90, output: 'link/out.pdf' })).toMatch(/outside/i);
    expect(await readdir(secret)).toEqual(['s.pdf']);
  });

  it('never overwrites a file', async () => {
    const a = await makePdf('a.pdf', ['one']);
    const before = await readFile(a);
    expect(await refused('pdf_rotate', { file: 'a.pdf', angle: 90, output: 'a.pdf' })).toMatch(/exists/i);
    expect((await readFile(a)).equals(before)).toBe(true);
    const first = await call('pdf_rotate', { file: 'a.pdf', angle: 90 });
    const second = await call('pdf_rotate', { file: 'a.pdf', angle: 90 });
    expect(first.files[0].path).not.toBe(second.files[0].path);
  });

  it('only writes files of the expected type', async () => {
    await makePdf('a.pdf', ['one']);
    expect(await refused('pdf_rotate', { file: 'a.pdf', angle: 90, output: 'startup.bat' })).toMatch(/\.pdf/);
    if (process.platform === 'win32') expect(await refused('pdf_rotate', { file: 'a.pdf', angle: 90, output: 'a.txt:x.pdf' })).toMatch(/name/i);
    expect((await call('pdf_rotate', { file: 'a.pdf', angle: 90, output: 'turned' })).files[0].path).toBe(path.join(docs, 'turned.pdf'));
  });

  it('accepts usual names: .jpeg, a dot in the middle, the folder itself in another case', async () => {
    await makePdf('a.pdf', ['one']);
    await noise(20, 20).png().toFile(path.join(docs, 'p.png'));
    expect((await call('image_convert', { file: 'p.png', format: 'jpeg', output: 'photo.jpeg' })).files[0].path).toBe(path.join(docs, 'photo.jpeg'));
    expect((await call('pdf_rotate', { file: 'a.pdf', angle: 90, output: 'report v1.2' })).files[0].path).toBe(path.join(docs, 'report v1.2.pdf'));
    if (process.platform === 'win32') expect((await call('pdf_split', { file: 'a.pdf', output_folder: docs.toUpperCase() })).files).toHaveLength(1);
  });

  it('refuses names that Windows cannot open or delete', async () => {
    await makePdf('a.pdf', ['one']);
    for (const output of ['nul.pdf', 'CON', 'com1.x.pdf']) expect(await refused('pdf_rotate', { file: 'a.pdf', angle: 90, output }), output).toMatch(/name/i);
    for (const folder of ['nul', 'dot.', 'space ', 'new:stream']) expect(await refused('pdf_split', { file: 'a.pdf', output_folder: folder }), folder).toMatch(/name/i);
    expect(await readdir(docs)).toEqual(['a.pdf']);
  });

  it('lists the files it can use, page by page', async () => {
    await makePdf('a.pdf', ['one']);
    await makePdf('b.pdf', ['one']);
    await writeFile(path.join(docs, 'notes.txt'), 'x');
    await mkdir(path.join(docs, 'sub'));
    const all = await call('list_files', {});
    expect(all.entries.map((e: any) => path.basename(e.path))).toEqual(['sub', 'a.pdf', 'b.pdf']);
    const page = await call('list_files', { folder: docs, limit: 1, offset: 1 });
    expect(page).toMatchObject({ total: 3, next_offset: 2 });
  });

  it('explains a missing, empty, damaged or protected file', async () => {
    await writeFile(path.join(docs, 'empty.pdf'), '');
    await writeFile(path.join(docs, 'bad.pdf'), 'not a pdf');
    await writeFile(path.join(docs, 'bad.png'), 'not an image');
    await makePdf('locked.pdf', ['one'], (doc) => {
      doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({ Filter: 'Standard', V: 1, R: 2, P: -4, O: 'x', U: 'y' }));
    });
    expect(await refused('pdf_info', { file: 'none.pdf' })).toMatch(/not found/i);
    expect(await refused('pdf_info', { file: 'empty.pdf' })).toMatch(/empty/i);
    expect(await refused('pdf_info', { file: 'bad.pdf' })).toMatch(/not a valid PDF|damaged/i);
    expect(await refused('pdf_extract_text', { file: 'bad.pdf' })).toMatch(/not a valid PDF|damaged/i);
    expect(await refused('image_info', { file: 'bad.png' })).toMatch(/image/i);
    expect(await call('pdf_info', { file: 'locked.pdf' })).toMatchObject({ encrypted: true });
    expect(await refused('pdf_rotate', { file: 'locked.pdf', angle: 90 })).toMatch(/password/i);
  });
});

describe('pdf', () => {
  it('reads the text page by page', async () => {
    await makePdf('a.pdf', ['alpha', 'beta', 'gamma']);
    expect(await texts('a.pdf')).toEqual(['alpha', 'beta', 'gamma']);
    expect((await call('pdf_extract_text', { file: 'a.pdf', pages: '2-' })).pages.map((p: any) => p.page)).toEqual([2, 3]);
    expect(await refused('pdf_extract_text', { file: 'a.pdf', pages: '9' })).toMatch(/3 pages/);
  });

  it('gives a long text in several parts, without losing a page', async () => {
    // Small letters: the reader ignores what goes over the edge of the page.
    await makePdf('long.pdf', Array(12).fill(''), async (doc) => {
      const font = await doc.embedFont(StandardFonts.Helvetica);
      for (const page of doc.getPages()) page.drawText('some words and some others\n'.repeat(110), { x: 20, y: 580, size: 4, lineHeight: 5, font });
    });
    const seen: number[] = [];
    let pages: string | undefined;
    expect((await call('pdf_extract_text', { file: 'long.pdf' })).next_pages).toMatch(/-12$/);
    for (let i = 0; i < 12; i += 1) {
      const part = await call('pdf_extract_text', { file: 'long.pdf', ...(pages ? { pages } : {}) });
      expect(JSON.stringify(part).length).toBeLessThan(30_000);
      seen.push(...part.pages.map((p: any) => p.page));
      if (!part.next_pages) break;
      pages = part.next_pages;
    }
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('says when a page has no text', async () => {
    await makePdf('scan.pdf', ['']);
    expect((await call('pdf_extract_text', { file: 'scan.pdf' })).note).toMatch(/scan/i);
  });

  it('does not lose a page whose type is missing, and refuses a false page count', async () => {
    await makePdf('a.pdf', ['one', 'two'], (doc) => { doc.getPage(1).node.delete(n('Type')); });
    expect((await call('pdf_info', { file: 'a.pdf' })).pages).toBe(2);
    await call('pdf_merge', { files: ['a.pdf', 'a.pdf'], output: 'm.pdf' });
    expect(await texts('m.pdf')).toEqual(['one', 'two', 'one', 'two']);
    await makePdf('b.pdf', ['one'], (doc) => { doc.catalog.Pages().set(n('Count'), PDFNumber.of(-1)); });
    expect(await refused('pdf_extract_text', { file: 'b.pdf' })).toMatch(/damaged/);
  });

  it('merges in the given order', async () => {
    await makePdf('a.pdf', ['a1', 'a2']);
    await makePdf('b.pdf', ['b1']);
    const { files } = await call('pdf_merge', { files: ['b.pdf', 'a.pdf'], output: 'all.pdf' });
    expect(files[0].pages).toBe(3);
    expect(await texts('all.pdf')).toEqual(['b1', 'a1', 'a2']);
  });

  it('extracts, reorders and repeats pages', async () => {
    await makePdf('a.pdf', ['one', 'two', 'three']);
    await call('pdf_extract_pages', { file: 'a.pdf', pages: '3,1-2,1', output: 'o.pdf' });
    expect(await texts('o.pdf')).toEqual(['three', 'one', 'two', 'one']);
    for (const pages of ['0', '4', 'x', '1,,2', '']) await refused('pdf_extract_pages', { file: 'a.pdf', pages });
  });

  it('does not hide the other pages inside an extracted page', async () => {
    await makePdf('a.pdf', ['public', 'CONFIDENTIAL'], (doc) => {
      const [first, second] = doc.getPages();
      const link = { Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 50, 50], P: second!.ref };
      first!.node.set(PDFName.of('Annots'), doc.context.obj([
        { ...link, Dest: [second!.ref, 'Fit'] },
        { ...link, A: { S: 'GoTo', D: [second!.ref, 'Fit'] } },
        { ...link, A: { S: 'URI', URI: doc.context.obj('x'), Next: { S: 'GoTo', D: [second!.ref, 'Fit'] } } },
      ]));
    });
    const { files } = await call('pdf_extract_pages', { file: 'a.pdf', pages: '1' });
    const out = await load(files[0].path);
    const kept = out.context.enumerateIndirectObjects().filter(([, o]: any) => o.get?.(PDFName.of('Type')) === PDFName.of('Page'));
    expect(kept).toHaveLength(1);
  });

  it('leaves behind the pictures of the other pages, even when all pages share one list of pictures', async () => {
    await makePdf('scan.pdf', ['', ''], async (doc) => {
      const { context } = doc;
      const picture = async (mark: string) => {
        const image = await doc.embedPng(await noise(8, 8).png().toBuffer());
        await image.embed();
        (context.lookup(image.ref) as PDFRawStream).dict.set(n('Mark'), PDFString.of(mark));
        return image.ref;
      };
      const shared = context.obj({ Mine: await picture('PUBLIC'), Other: await picture('CONFIDENTIAL') });
      // The picture of page 1 is drawn by a form which has no list of its own.
      const form = context.register(context.flateStream('/Mine Do', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1] }));
      shared.set(n('Form'), form);
      const resources = context.register(context.obj({ XObject: shared }));
      doc.getPages().forEach((page, i) => {
        page.node.set(n('Resources'), resources);
        page.node.set(n('Contents'), context.register(context.flateStream(`q 100 0 0 100 0 0 cm ${i ? '/Other' : '/Form'} Do Q`)));
      });
    });
    const { files, warnings } = await call('pdf_extract_pages', { file: 'scan.pdf', pages: '1' });
    const all = await everything(files[0].path);
    expect(all).toContain('PUBLIC');
    expect(all).not.toContain('CONFIDENTIAL');
    expect(warnings).toBeUndefined();
  });

  it('says so when it cannot tell which pictures a page uses', async () => {
    await makePdf('a.pdf', ['x'], (doc) => {
      doc.getPage(0).node.set(n('Contents'), doc.context.register(doc.context.stream('broken', { Filter: 'FlateDecode' })));
    });
    expect((await call('pdf_extract_pages', { file: 'a.pdf', pages: '1' })).warnings.join()).toMatch(/other pages/i);
  });

  it('leaves behind what a signature, a print setting or a program attached to the page', async () => {
    await makePdf('a.pdf', ['public', 'CONFIDENTIAL'], (doc) => {
      const { context } = doc;
      const [first, second] = doc.getPages();
      const signature = context.register(context.obj({ Type: 'Sig', Reference: [{ Type: 'SigRef', TransformMethod: 'FieldMDP', Data: context.trailerInfo.Root! }] }));
      const field = context.register(context.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Sig', T: PDFString.of('s'), V: signature, Rect: [0, 0, 9, 9], PA: { D: [second!.ref] } }));
      first!.node.set(n('Annots'), context.obj([field]));
      first!.node.set(n('SeparationInfo'), context.obj({ Pages: [first!.ref, second!.ref] }));
      first!.node.set(n('DPart'), context.register(context.obj({ Start: second!.ref })));
      first!.node.set(n('PieceInfo'), context.obj({ App: { Private: context.register(context.flateStream('CONFIDENTIAL')) } }));
    });
    const { files } = await call('pdf_extract_pages', { file: 'a.pdf', pages: '1' });
    expect(await everything(files[0].path)).not.toContain('CONFIDENTIAL');
    expect(await texts(files[0].path)).toEqual(['public']);
  });

  it('keeps the answers of a form visible in the copied pages', async () => {
    await makePdf('form.pdf', ['form'], (doc) => {
      const field = doc.getForm().createTextField('person.name');
      field.setText('Ada');
      field.addToPage(doc.getPage(0), { x: 50, y: 400 });
    });
    const { files } = await call('pdf_extract_pages', { file: 'form.pdf', pages: '1' });
    const widget = (await load(files[0].path)).getPage(0).node.Annots()!.lookup(0) as any;
    // Readers skip a field that has no type or no name, whatever its appearance.
    expect(String(widget.lookup(PDFName.of('FT')))).toBe('/Tx');
    expect(widget.lookup(PDFName.of('T')).decodeText()).toBe('person.name');
    expect(widget.lookup(PDFName.of('V')).decodeText()).toBe('Ada');
    expect(widget.lookup(PDFName.of('AP'))).toBeDefined();
  });

  it('warns when an answer has no drawing of its own', async () => {
    await makePdf('a.pdf', ['x'], (doc) => {
      doc.getPage(0).node.set(n('Annots'), doc.context.obj([{ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('name'), V: PDFString.of('Ada'), Rect: [0, 0, 9, 9] }]));
    });
    expect((await call('pdf_extract_pages', { file: 'a.pdf', pages: '1' })).warnings.join()).toMatch(/invisible/i);
  });

  it('splits into parts', async () => {
    await makePdf('a.pdf', ['1', '2', '3', '4', '5']);
    const { files } = await call('pdf_split', { file: 'a.pdf', pages_per_file: 2 });
    expect(files.map((f: any) => f.pages)).toEqual([2, 2, 1]);
    expect(await texts(files[1].path)).toEqual(['3', '4']);
  });

  it('rotates the chosen pages, on top of the present rotation', async () => {
    await makePdf('a.pdf', ['1', '2'], (doc) => doc.getPage(0).setRotation(degrees(270)));
    const { files } = await call('pdf_rotate', { file: 'a.pdf', angle: 180, pages: '1' });
    expect((await load(files[0].path)).getPages().map((p) => p.getRotation().angle)).toEqual([90, 0]);
  });

  it('rotates once a page that is listed twice', async () => {
    await makePdf('a.pdf', ['x'], (doc) => {
      const { ref } = doc.getPage(0);
      doc.catalog.Pages().set(n('Kids'), doc.context.obj([ref, ref]));
      doc.catalog.Pages().set(n('Count'), PDFNumber.of(2));
    });
    const { files } = await call('pdf_rotate', { file: 'a.pdf', angle: 90 });
    expect((await load(files[0].path)).getPage(0).getRotation().angle).toBe(90);
  });

  it('adds page numbers and a watermark that can be read', async () => {
    await makePdf('a.pdf', ['x', 'y']);
    await call('pdf_add_page_numbers', { file: 'a.pdf', format: '{page} / {total}', start: 5, output: 'n.pdf' });
    expect(await texts('n.pdf')).toEqual([expect.stringContaining('5 / 6'), expect.stringContaining('6 / 6')]);
    await call('pdf_watermark', { file: 'a.pdf', text: 'DRAFT é', output: 'w.pdf' });
    expect((await texts('w.pdf'))[1]).toContain('DRAFT é');
    expect(await refused('pdf_watermark', { file: 'a.pdf', text: '草稿' })).toMatch(/Latin/);
  });

  it('puts the number at the bottom of what the reader sees, on rotated and cropped pages', async () => {
    const { getDocumentProxy } = await import('unpdf');
    const cropped = (doc: PDFDocument) => doc.getPage(0).setCropBox(20, 30, 300, 500);
    const upsideDown = (doc: PDFDocument) => doc.getPage(0).node.set(n('MediaBox'), doc.context.obj([400, 600, 0, 0]));
    const tooLarge = (doc: PDFDocument) => doc.getPage(0).setCropBox(-100, -100, 700, 900);
    for (const [angle, box] of [[0, cropped], [90, cropped], [180, cropped], [270, cropped], [0, upsideDown], [0, tooLarge]] as const) {
      await makePdf(`r${angle}.pdf`, [''], (doc) => {
        box(doc);
        doc.getPage(0).setRotation(degrees(angle));
      });
      const { files } = await call('pdf_add_page_numbers', { file: `r${angle}.pdf`, output: `${angle}-${box.name}` });
      const page = await (await getDocumentProxy(new Uint8Array(await readFile(files[0].path)))).getPage(1);
      const view = page.getViewport({ scale: 1 });
      const item = (await page.getTextContent()).items.find((i: any) => i.str === '1') as any;
      const [x, y] = view.convertToViewportPoint(item.transform[4], item.transform[5]);
      expect(x / view.width, `x at ${angle}`).toBeCloseTo(0.5, 1);
      expect(view.height - y!, `y at ${angle}`).toBeGreaterThan(10);
      expect(view.height - y!, `y at ${angle}`).toBeLessThan(50);
    }
  });

  it('describes and fills a form', async () => {
    await makePdf('form.pdf', ['form'], (doc) => {
      const form = doc.getForm();
      form.createTextField('name').addToPage(doc.getPage(0), { x: 50, y: 400 });
      form.createCheckBox('agree').addToPage(doc.getPage(0), { x: 50, y: 300 });
      const list = form.createDropdown('color');
      list.addOptions(['red', 'blue']);
      list.addToPage(doc.getPage(0), { x: 50, y: 200 });
    });
    const info = await call('pdf_info', { file: 'form.pdf' });
    expect(info.form_fields).toEqual([
      { name: 'name', type: 'text', value: '' },
      { name: 'agree', type: 'checkbox', value: false },
      { name: 'color', type: 'dropdown', value: [], options: ['red', 'blue'] },
    ]);
    const { files } = await call('pdf_fill_form', { file: 'form.pdf', fields: { name: 'Zoé', agree: true, color: 'blue' } });
    const form = (await load(files[0].path)).getForm();
    expect([form.getTextField('name').getText(), form.getCheckBox('agree').isChecked(), form.getDropdown('color').getSelected()]).toEqual(['Zoé', true, ['blue']]);
    expect(await refused('pdf_fill_form', { file: 'form.pdf', fields: { nom: 'x' } })).toMatch(/name.*agree.*color/s);
    expect(await refused('pdf_fill_form', { file: 'form.pdf', fields: { color: 'green' } })).toMatch(/red.*blue/s);
    expect(await refused('pdf_fill_form', { file: 'form.pdf', fields: { agree: 'yes' } })).toMatch(/true or false/);
  });

  it('fills one field without being stopped by another, and accepts a free value where the form does', async () => {
    await makePdf('form.pdf', ['form'], (doc) => {
      const form = doc.getForm();
      form.createTextField('name').addToPage(doc.getPage(0), { x: 50, y: 400 });
      form.createTextField('city').addToPage(doc.getPage(0), { x: 50, y: 300 });
      const country = form.createDropdown('country');
      country.addOptions(['FR']);
      country.enableEditing();
      country.addToPage(doc.getPage(0), { x: 50, y: 200 });
    });
    // A name with letters outside Latin-1 and no drawing, as other programs write them.
    const doc = await load(path.join(docs, 'form.pdf'));
    const city = doc.getForm().getTextField('city').acroField;
    city.dict.set(n('V'), PDFHexString.fromText('Łódź'));
    city.getWidgets().forEach((w) => w.dict.delete(n('AP')));
    await writeFile(path.join(docs, 'form.pdf'), await doc.save({ updateFieldAppearances: false }));
    const { files } = await call('pdf_fill_form', { file: 'form.pdf', fields: { name: 'Ada', country: 'Belgique' } });
    const form = (await load(files[0].path)).getForm();
    expect([form.getTextField('name').getText(), form.getTextField('city').getText(), form.getDropdown('country').getSelected()]).toEqual(['Ada', 'Łódź', ['Belgique']]);
    expect(await everything(files[0].path)).toMatch(/Ada[^]*Tj/);
  });

  it('chooses between the boxes of a same question, and clears a choice', async () => {
    await makePdf('form.pdf', ['form'], (doc) => {
      const { context } = doc;
      const drawing = () => context.register(context.stream(''));
      const boxes = ['Yes', 'No'].map((v) => context.register(context.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [0, 0, 9, 9], AS: 'Off', AP: { N: { [v]: drawing(), Off: drawing() } } })));
      const field = context.register(context.obj({ FT: 'Btn', T: PDFString.of('married'), Kids: boxes }));
      boxes.forEach((b) => (context.lookup(b) as any).set(n('Parent'), field));
      const radio = doc.getForm().createRadioGroup('size');
      radio.addOptionToPage('S', doc.getPage(0), { x: 50, y: 100 });
      radio.addOptionToPage('L', doc.getPage(0), { x: 90, y: 100 });
      radio.select('S');
      doc.getForm().acroForm.addField(field);
      boxes.forEach((b) => doc.getPage(0).node.addAnnot(b));
    });
    expect((await call('pdf_info', { file: 'form.pdf' })).form_fields).toContainEqual({ name: 'married', type: 'checkbox', value: false, options: ['Yes', 'No'] });
    expect(await refused('pdf_fill_form', { file: 'form.pdf', fields: { married: true } })).toMatch(/Yes, No/);
    await call('pdf_fill_form', { file: 'form.pdf', fields: { married: 'No', size: false }, output: 'o.pdf' });
    const fields = (await call('pdf_info', { file: 'o.pdf' })).form_fields;
    expect(fields).toContainEqual({ name: 'married', type: 'checkbox', value: 'No', options: ['Yes', 'No'] });
    expect(fields).toContainEqual({ name: 'size', type: 'radio', value: '', options: ['S', 'L'] });
  });

  it('really erases the metadata, not only the link to it', async () => {
    await makePdf('a.pdf', ['x'], (doc) => {
      doc.setAuthor('SecretAuthor');
      const xmp = doc.context.register(doc.context.stream('<x>SecretXmp</x>', { Type: 'Metadata', Subtype: 'XML' }));
      doc.catalog.set(PDFName.of('Metadata'), xmp);
      doc.getPage(0).node.set(PDFName.of('Metadata'), doc.context.register(doc.context.stream('<x>SecretXmp without its type</x>')));
      // What an earlier version of the file left behind, and what drawing programs write in a layer.
      doc.context.register(doc.context.obj({ Author: PDFString.of('SecretAuthor of an old version') }));
      doc.getPage(0).node.set(n('Resources'), doc.context.obj({
        Font: doc.getPage(0).node.Resources()!.get(n('Font'))!,
        Properties: { L: { Type: 'OCG', Name: PDFString.of('Layer'), Usage: { CreatorInfo: { Creator: PDFString.of('SecretProgram') } }, Metadata: doc.context.register(doc.context.stream('<x>SecretXmp nested</x>')) } },
      }));
    });
    expect((await call('pdf_info', { file: 'a.pdf' })).metadata.author).toBe('SecretAuthor');
    const { files } = await call('pdf_remove_metadata', { file: 'a.pdf' });
    expect((await call('pdf_info', { file: files[0].path })).metadata).toEqual({});
    expect(await everything(files[0].path)).not.toMatch(/Secret/i);
    expect(await texts(files[0].path)).toEqual(['x']);
  });

  it('warns when a signature or a form will not survive', async () => {
    await makePdf('s.pdf', ['x'], (doc) => {
      doc.getForm().createTextField('t').addToPage(doc.getPage(0));
      doc.getForm().acroForm.dict.set(PDFName.of('SigFlags'), doc.context.obj(1));
    });
    expect((await call('pdf_rotate', { file: 's.pdf', angle: 90 })).warnings.join()).toMatch(/signature/i);
    expect((await call('pdf_extract_pages', { file: 's.pdf', pages: '1' })).warnings.join()).toMatch(/form/i);
  });

  it('stops a file made to run forever, then keeps working', async () => {
    // Forty levels, each listing the next one twice: a thousand billion pages in a few kilobytes.
    await makePdf('bomb.pdf', ['x'], (doc) => {
      let kid = doc.getPage(0).ref;
      for (let i = 0; i < 40; i += 1) kid = doc.context.register(doc.context.obj({ Type: 'Pages', Count: 2, Kids: [kid, kid] }));
      doc.catalog.set(PDFName.of('Pages'), kid);
    });
    expect(await refused('pdf_rotate', { file: 'bomb.pdf', angle: 90 })).toMatch(/too many pages/i);
    await makePdf('a.pdf', ['fine']);
    expect(await texts('a.pdf')).toEqual(['fine']);
  });
});

describe('images', () => {
  it('converts, resizes, and removes the location by default', async () => {
    await noise(400, 200).withExif({ IFD0: { Copyright: 'SecretOwner' }, IFD3: { GPSLatitudeRef: 'N' } }).jpeg().toFile(path.join(docs, 'p.jpg'));
    expect(await call('image_info', { file: 'p.jpg' })).toMatchObject({ format: 'jpeg', width: 400, height: 200, has_exif: true });
    const { files } = await call('image_convert', { file: 'p.jpg', format: 'webp', max_width: 100 });
    expect(files[0]).toMatchObject({ width: 100, height: 50 });
    expect(path.extname(files[0].path)).toBe('.webp');
    expect((await sharp(files[0].path).metadata()).exif).toBeUndefined();
    const kept = await call('image_convert', { file: 'p.jpg', format: 'jpeg', keep_metadata: true });
    expect((await sharp(files[0].path).metadata()).format).toBe('webp');
    expect((await sharp(kept.files[0].path).metadata()).exif!.toString('latin1')).toContain('SecretOwner');
  });

  it('applies the camera orientation before dropping it', async () => {
    await noise(40, 20).withMetadata({ orientation: 6 }).jpeg().toFile(path.join(docs, 'o.jpg'));
    expect((await call('image_convert', { file: 'o.jpg', format: 'png' })).files[0]).toMatchObject({ width: 20, height: 40 });
  });

  it('gets under a maximum size, or says it cannot', async () => {
    await noise(600, 600).png().toFile(path.join(docs, 'n.png'));
    const { files } = await call('image_convert', { file: 'n.png', format: 'jpeg', max_size_kb: 150 });
    expect(files[0].size_bytes).toBeLessThanOrEqual(150 * 1024);
    expect(files[0].size_bytes).toBeGreaterThan(75 * 1024);
    expect(await refused('image_convert', { file: 'n.png', format: 'jpeg', max_size_kb: 2 })).toMatch(/max_width/);
    expect(await refused('image_convert', { file: 'n.png', format: 'png', max_size_kb: 100 })).toMatch(/jpeg/);
  });

  it('says which limit a very wide image goes over', async () => {
    await sharp({ create: { width: 17000, height: 2, channels: 3, background: '#fff' } }).png().toFile(path.join(docs, 'wide.png'));
    expect(await refused('image_convert', { file: 'wide.png', format: 'webp' })).toMatch(/16383/);
  });

  it('keeps every page of a scanned TIFF', async () => {
    const pixels = await noise(40, 180).raw().toBuffer();
    await sharp(pixels, { raw: { width: 40, height: 180, channels: 3, pageHeight: 60 } }).tiff().toFile(path.join(docs, 'scan.tiff'));
    expect((await call('images_to_pdf', { files: ['scan.tiff'] })).files[0].pages).toBe(3);
    expect((await call('image_convert', { file: 'scan.tiff', format: 'png' })).warnings.join()).toMatch(/first/i);
  });

  it('puts images in a PDF, one per page', async () => {
    await noise(300, 100).png().toFile(path.join(docs, 'a.png'));
    await noise(100, 300).webp().toFile(path.join(docs, 'b.webp'));
    const { files } = await call('images_to_pdf', { files: ['a.png', 'b.webp'], output: 'i.pdf' });
    expect(files[0].pages).toBe(2);
    const sizes = (await load(files[0].path)).getPages().map((p) => p.getWidth() > p.getHeight());
    expect(sizes).toEqual([true, false]);
  });
});

describe('qr codes', () => {
  it('makes a code that a phone can read, accents included', async () => {
    const text = 'https://example.org/é?a=1&b=2';
    const { files } = await call('qr_create', { text, output: 'q.png' });
    const { data, info } = await sharp(files[0].path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data).toBe(text);
    const svg = await call('qr_create', { text, output: 'q.svg' });
    expect(await readFile(svg.files[0].path, 'utf8')).toMatch(/^<svg/);
    expect(await refused('qr_create', { text: 'x'.repeat(4000) })).toMatch(/long/i);
  });

  it('keeps a long text readable, or asks for a larger size', async () => {
    const text = Array.from({ length: 2300 }, (_, i) => 'abcdefghij KLMNOP?/&'[(i * 7) % 20]).join('');
    for (const [length, size] of [[300, 200], [1000, 600], [2300, 600]] as const) {
      const { files } = await call('qr_create', { text: text.slice(0, length), size });
      const { data, info } = await sharp(files[0].path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      expect([info.width, info.height]).toEqual([size, size]);
      expect(jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data, `${length} in ${size}`).toBe(text.slice(0, length));
    }
    expect(await refused('qr_create', { text, size: 200 })).toMatch(/size/i);
  });
});
