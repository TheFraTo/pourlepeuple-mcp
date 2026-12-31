import { inflateSync, constants } from 'node:zlib';
import {
  decodePDFRawStream, degrees, PDFArray, PDFCheckBox, PDFDict, PDFDocument, PDFDropdown, PDFHexString, PDFName, PDFNumber, PDFOptionList, PDFPageLeaf, PDFPageTree,
  PDFRadioGroup, PDFRawStream, PDFRef, PDFStream, PDFString, PDFTextField, rgb, StandardFonts, type PDFFont, type PDFObject, type PDFPage,
} from 'pdf-lib';
import sharp from 'sharp';
import { getDocumentProxy } from 'unpdf';
import type { Job, JobResult } from './jobs.js';

const MAX_PAGES = 5000;
const MAX_PARTS = 200;
/** Text sent back in one answer, in characters. */
const TEXT_LIMIT = 25_000;
const PASSWORD = 'This PDF is protected by a password. Remove the password first, then try again.';
const n = (name: string): PDFName => PDFName.of(name);

async function open(bytes: Uint8Array): Promise<PDFDocument> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  } catch {
    throw new Error('This file is not a valid PDF, or it is damaged.');
  }
  if (!doc.isEncrypted) countPages(doc);
  return doc;
}

async function openUnlocked(bytes: Uint8Array): Promise<PDFDocument> {
  const doc = await open(bytes);
  if (doc.isEncrypted) throw new Error(PASSWORD);
  return doc;
}

/**
 * A small file can cite the same group of pages again and again, and claim billions of pages.
 * On the way, gives their type back to the pages that lack one: pdf-lib would lose them without a word.
 */
function countPages(doc: PDFDocument): void {
  const { context } = doc;
  const damaged = () => new Error('This PDF is damaged: its list of pages cannot be read.');
  const root = doc.catalog.get(n('Pages'));
  if (!root) throw damaged();
  const todo: PDFObject[] = [root];
  let nodes = 0;
  let leaves = 0;
  while (todo.length) {
    const item = todo.pop()!;
    nodes += 1;
    if (nodes > MAX_PAGES * 2) throw new Error(`This PDF has too many pages (the limit is ${MAX_PAGES}).`);
    let node = context.lookup(item);
    if (!(node instanceof PDFDict)) throw damaged();
    if (!(node instanceof PDFPageTree) && !(node instanceof PDFPageLeaf)) {
      if (!(item instanceof PDFRef)) throw damaged();
      const isGroup = node.has(n('Kids'));
      node.set(n('Type'), n(isGroup ? 'Pages' : 'Page'));
      node = isGroup ? PDFPageTree.fromMapWithContext(node.asMap(), context) : PDFPageLeaf.fromMapWithContext(node.asMap(), context);
      context.assign(item, node);
    }
    if (node instanceof PDFPageLeaf) {
      leaves += 1;
      continue;
    }
    const kids = (node as PDFPageTree).lookup(n('Kids'));
    if (!(kids instanceof PDFArray)) throw damaged();
    if (kids.size() > MAX_PAGES * 2) throw new Error(`This PDF has too many pages (the limit is ${MAX_PAGES}).`);
    todo.push(...kids.asArray());
  }
  if (!leaves) throw damaged();
}

/** "1-3,5,8-" gives page indexes, in the order written. "5-1" goes backwards. */
export function parsePages(spec: string | undefined, total: number): number[] {
  if (spec === undefined) return Array.from({ length: total }, (_, i) => i);
  const wrong = (part: string) => new Error(`Invalid page selection "${part}". This document has ${total} pages. Write for example "1-3,5,8-".`);
  const pages: number[] = [];
  for (const part of spec.split(',')) {
    const match = /^\s*(?:(\d{1,6})\s*(-\s*(\d{1,6})?)?)\s*$/.exec(part);
    if (!match) throw wrong(part);
    const from = Number(match[1]);
    const to = match[2] ? (match[3] ? Number(match[3]) : total) : from;
    if (from < 1 || to < 1 || from > total || to > total) throw wrong(part);
    for (let p = from; ; p += from <= to ? 1 : -1) {
      pages.push(p - 1);
      if (pages.length > MAX_PAGES) throw new Error(`Too many pages: the limit is ${MAX_PAGES}.`);
      if (p === to) break;
    }
  }
  return pages;
}

function hasSignature(doc: PDFDocument): boolean {
  const form = doc.catalog.lookup(n('AcroForm'));
  const flags = form instanceof PDFDict ? form.lookup(n('SigFlags')) : undefined;
  return flags instanceof PDFNumber && (flags.asNumber() & 1) === 1;
}

function editWarnings(doc: PDFDocument): string[] {
  return hasSignature(doc) ? ['The original has a digital signature. It is no longer valid in the new file.'] : [];
}

function copyWarnings(doc: PDFDocument): string[] {
  const warnings = editWarnings(doc);
  if (doc.catalog.get(n('AcroForm'))) warnings.push('The original has a form. Its answers stay visible, but its fields can no longer be filled in.');
  if (doc.catalog.get(n('OCProperties'))) warnings.push('The original has layers. A hidden layer may be visible in the new file: check it before sharing.');
  return warnings;
}

const set = (names: string) => new Set(names.split(' ').map(n));
const PAGE_KEYS = set('Type Parent Resources Contents MediaBox CropBox BleedBox TrimBox ArtBox Rotate UserUnit Group Annots Tabs');
const ANNOTATION_KEYS = set('Type Subtype Rect Contents NM M F AP AS Border C CA ca BM T Subj RC DA DS Q CL IC LE BE BS RD L Vertices InkList '
  + 'QuadPoints Name IT H MK Sy FT Ff V MaxLen Opt TU FS Open State StateModel CreationDate Cap CP CO LL LLE LLO RO Measure A Popup');

/**
 * Cuts what ties the chosen pages to the rest of the document. Gives back warnings.
 *
 * pdf-lib copies everything a page refers to. A simple "go to page 2" link, a signature or a shared
 * list of pictures would therefore put the other pages, unseen, inside a file that is supposed to
 * hold only the first. So only what is known to be safe and useful is kept.
 */
function isolatePages(doc: PDFDocument, indexes: number[]): string[] {
  let unsure = false;
  let undrawn = false;
  const pruned = new Set<PDFDict>();
  const prune = (owner: PDFDict, resources: unknown, content: PDFObject | undefined) => {
    try {
      pruneResources(doc, owner, resources, content, pruned);
    } catch {
      unsure = true;
    }
  };
  const clean = (annot: PDFDict) => {
    detachField(annot);
    keepOnly(annot, ANNOTATION_KEYS);
    if (annot.lookup(n('FT')) === n('Sig')) annot.delete(n('V'));
    const action = annot.lookup(n('A'));
    const link = action instanceof PDFDict && action.lookup(n('S')) === n('URI') ? action.get(n('URI')) : undefined;
    if (link) annot.set(n('A'), doc.context.obj({ S: 'URI', URI: link })); else annot.delete(n('A'));
    const drawings = annot.lookup(n('AP'));
    if (annot.has(n('FT')) && annot.has(n('V')) && !(drawings instanceof PDFDict && drawings.has(n('N')))) undrawn = true;
    for (const stream of streamsIn(drawings)) prune(stream.dict, stream.dict.lookup(n('Resources')), stream);
  };
  for (const i of new Set(indexes)) {
    const { node } = doc.getPage(i);
    keepOnly(node, PAGE_KEYS);
    prune(node, node.Resources(), node.get(n('Contents')));
    const annots = node.lookup(n('Annots'));
    if (!(annots instanceof PDFArray)) continue;
    for (let j = 0; j < annots.size(); j += 1) {
      const annot = annots.lookup(j);
      if (!(annot instanceof PDFDict)) continue;
      const popup = annot.lookup(n('Popup'));
      if (popup instanceof PDFDict) {
        clean(popup);
        popup.delete(n('Popup'));
      }
      clean(annot);
    }
  }
  return [
    ...(unsure ? ['The content of some pages cannot be analyzed: the new file may still hold pictures of the other pages, unseen. Check it before sharing.'] : []),
    ...(undrawn ? ['Some answers of the form have no drawing of their own: they may be invisible in the new file. Check it.'] : []),
  ];
}

function keepOnly(dict: PDFDict, keys: Set<PDFName>): void {
  for (const key of dict.keys()) if (!keys.has(key)) dict.delete(key);
}

/** The streams of a dictionary, and of the dictionaries it holds: the drawings of an annotation, for example. */
function streamsIn(value: unknown, depth = 0): PDFStream[] {
  if (value instanceof PDFStream) return [value];
  if (!(value instanceof PDFDict) || depth > 2) return [];
  return value.keys().flatMap((key) => streamsIn(value.lookup(key), depth + 1));
}

/**
 * Keeps, in the resources of a page or of a drawing (fonts, pictures...), only what its content names.
 * Scanners often give every page one same list, with the pictures of all the pages.
 */
function pruneResources(doc: PDFDocument, owner: PDFDict, resources: unknown, content: PDFObject | undefined, done: Set<PDFDict>): void {
  if (!(resources instanceof PDFDict) || done.has(owner)) return;
  done.add(owner);
  const used = namesIn(doc, content);
  const kept = new Map<PDFName, PDFObject>();
  // A drawing without resources uses those of the page: the names it holds count too, then those they lead to.
  const read = new Set<PDFDict>();
  for (let before = -1; before !== used.size;) {
    before = used.size;
    for (const group of resources.keys()) {
      const all = resources.lookup(group);
      if (!(all instanceof PDFDict)) {
        kept.set(group, resources.get(group)!);
        continue;
      }
      const chosen = doc.context.obj({});
      for (const [name, value] of all.entries()) {
        if (!used.has(name) && !name.decodeText().startsWith('Default')) continue;
        chosen.set(name, value);
        for (const drawing of drawingsOf(all.lookup(name))) {
          const own = drawing.dict.lookup(n('Resources'));
          if (own instanceof PDFDict) {
            pruneResources(doc, drawing.dict, own, drawing.content, done);
          } else if (!read.has(drawing.dict)) {
            read.add(drawing.dict);
            namesIn(doc, drawing.content).forEach((x) => used.add(x));
          }
          for (const key of ['PieceInfo', 'LastModified', 'StructParent', 'StructParents', 'Ref', 'OPI']) drawing.dict.delete(n(key));
        }
      }
      kept.set(group, chosen);
    }
  }
  const result = doc.context.obj({});
  kept.forEach((value, key) => result.set(key, value));
  owner.set(n('Resources'), result);
}

/** What can draw other resources: a form, a pattern, the mask of a graphics state, the letters of a drawn font. */
function drawingsOf(value: unknown): { dict: PDFDict; content: PDFObject | undefined }[] {
  if (value instanceof PDFStream) {
    const isPicture = value.dict.lookup(n('Subtype')) === n('Image');
    return [{ dict: value.dict, content: isPicture ? undefined : value }];
  }
  if (!(value instanceof PDFDict)) return [];
  const letters = value.lookup(n('CharProcs'));
  if (letters instanceof PDFDict) return [{ dict: value, content: letters }];
  const mask = value.lookup(n('SMask'));
  const form = mask instanceof PDFDict ? mask.lookup(n('G')) : undefined;
  return form instanceof PDFStream ? [{ dict: form.dict, content: form }] : [];
}

/** Every /Name written in a content. Reading too many of them is harmless: a little more is kept. */
function namesIn(doc: PDFDocument, content: PDFObject | undefined): Set<PDFName> {
  const names = new Set<PDFName>();
  const value = doc.context.lookup(content);
  const streams = value instanceof PDFArray ? value.asArray().map((x) => doc.context.lookup(x)) : value instanceof PDFDict ? value.keys().map((k) => value.lookup(k)) : [value];
  // The content of a page may be cut into several parts, read one after the other.
  const text = streams.filter((x) => x instanceof PDFStream).map((x) => Buffer.from(decoded(x)).toString('latin1')).join('\n');
  for (const [, name] of text.matchAll(/\/([^\s\0()<>[\]{}/%]+)/g)) names.add(n(name!));
  return names;
}

function decoded(stream: PDFStream): Uint8Array {
  if (!(stream instanceof PDFRawStream)) return stream.getContents();
  const filter = stream.dict.lookup(n('Filter'));
  const only = filter instanceof PDFArray && filter.size() === 1 ? filter.lookup(0) : filter;
  // A few kilobytes can unfold into gigabytes: Node stops at the given size, pdf-lib does not.
  if (only === n('FlateDecode') && !stream.dict.has(n('DecodeParms'))) {
    return inflateSync(stream.contents, { maxOutputLength: 200_000_000, finishFlush: constants.Z_SYNC_FLUSH });
  }
  return decodePDFRawStream(stream).decode();
}

/** Brings down into a form box what it inherits from its parents: without a type and a name, readers do not show it. */
function detachField(annot: PDFDict): void {
  if (annot.lookup(n('Subtype')) !== n('Widget')) return;
  const names: string[] = [];
  let node: unknown = annot;
  for (let depth = 0; node instanceof PDFDict && depth < 50; depth += 1) {
    const name = node.lookup(n('T'));
    if (name instanceof PDFString || name instanceof PDFHexString) names.unshift(name.decodeText());
    for (const key of ['FT', 'Ff', 'V', 'DA', 'Q', 'MaxLen', 'Opt']) {
      const value = node.get(n(key));
      if (value && !annot.has(n(key))) annot.set(n(key), value);
    }
    node = node.lookup(n('Parent'));
  }
  annot.set(n('T'), PDFHexString.fromText(names.join('.')));
}

async function copy(sources: { doc: PDFDocument; pages: number[] }[]): Promise<{ bytes: Uint8Array; pages: number }> {
  const out = await PDFDocument.create({ updateMetadata: false });
  for (const { doc, pages } of sources) for (const page of await out.copyPages(doc, pages)) out.addPage(page);
  return { bytes: await out.save(), pages: out.getPageCount() };
}

/** Coordinates as the reader sees the page: (0, 0) is the visible bottom left corner. */
function view(page: PDFPage): { width: number; height: number; at: (u: number, v: number) => { x: number; y: number }; angle: number } {
  // Corners may be written in any order, and only what is inside both boxes is shown.
  const [media, crop] = [page.getMediaBox(), page.getCropBox()].map((b) => ({
    left: Math.min(b.x, b.x + b.width), right: Math.max(b.x, b.x + b.width), bottom: Math.min(b.y, b.y + b.height), top: Math.max(b.y, b.y + b.height),
  })) as [Record<'left' | 'right' | 'bottom' | 'top', number>, Record<'left' | 'right' | 'bottom' | 'top', number>];
  const both = {
    left: Math.max(media.left, crop.left), right: Math.min(media.right, crop.right), bottom: Math.max(media.bottom, crop.bottom), top: Math.min(media.top, crop.top),
  };
  const box = both.right > both.left && both.top > both.bottom ? both : media;
  const [x, y, w, h] = [box.left, box.bottom, box.right - box.left, box.top - box.bottom];
  const angle = ((page.getRotation().angle % 360) + 360) % 360;
  if (angle === 90) return { width: h, height: w, angle, at: (u, v) => ({ x: x + w - v, y: y + u }) };
  if (angle === 180) return { width: w, height: h, angle, at: (u, v) => ({ x: x + w - u, y: y + h - v }) };
  if (angle === 270) return { width: h, height: w, angle, at: (u, v) => ({ x: x + v, y: y + h - u }) };
  return { width: w, height: h, angle: 0, at: (u, v) => ({ x: x + u, y: y + v }) };
}

function widthOf(font: PDFFont, text: string, size: number): number {
  try {
    return font.widthOfTextAtSize(text, size);
  } catch {
    throw new Error('This text has characters that are not available. Only the letters of Western European languages (Latin-1), digits and common signs can be written.');
  }
}

function formFields(doc: PDFDocument) {
  if (!doc.catalog.get(n('AcroForm'))) return [];
  return doc.getForm().getFields().map((field) => {
    const name = field.getName();
    if (field instanceof PDFTextField) return { name, type: 'text', value: safe(() => field.getText()) ?? '' };
    if (field instanceof PDFCheckBox) {
      const options = boxOptions(field);
      if (options.length < 2) return { name, type: 'checkbox', value: field.isChecked() };
      const value = field.acroField.getValue().decodeText();
      return { name, type: 'checkbox', value: options.includes(value) ? value : false, options };
    }
    if (field instanceof PDFRadioGroup) return { name, type: 'radio', value: field.getSelected() ?? '', options: field.getOptions() };
    if (field instanceof PDFDropdown) return { name, type: 'dropdown', value: field.getSelected(), options: field.getOptions() };
    if (field instanceof PDFOptionList) return { name, type: 'list', value: field.getSelected(), options: field.getOptions() };
    return { name, type: 'other' };
  });
}

/** Several boxes may share one name, as "Yes" and "No" do: each has its own value. */
function boxOptions(field: PDFCheckBox): string[] {
  return [...new Set(field.acroField.getWidgets().flatMap((w) => w.getOnValue()?.decodeText() ?? []))];
}

function safe<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

const pdf = async (doc: PDFDocument, suffix: string, warnings = editWarnings(doc)): Promise<JobResult> =>
  ({ parts: [{ suffix, ext: '.pdf', bytes: await doc.save({ updateFieldAppearances: false }), info: { pages: doc.getPageCount() } }], warnings });

export const info: Job = async ([file]) => {
  const doc = await open(file!);
  if (doc.isEncrypted) return { data: { encrypted: true, note: PASSWORD } };
  const metadata = {
    title: safe(() => doc.getTitle()), author: safe(() => doc.getAuthor()), subject: safe(() => doc.getSubject()),
    keywords: safe(() => doc.getKeywords()), creator: safe(() => doc.getCreator()), producer: safe(() => doc.getProducer()),
    created: safe(() => doc.getCreationDate()?.toISOString()), modified: safe(() => doc.getModificationDate()?.toISOString()),
  };
  const first = doc.getPageCount() ? view(doc.getPage(0)) : undefined;
  const fields = formFields(doc);
  return {
    data: {
      encrypted: false,
      pages: doc.getPageCount(),
      ...(first ? { first_page_mm: [first.width, first.height].map((v) => Math.round((v * 25.4) / 72)) } : {}),
      metadata: Object.fromEntries(Object.entries(metadata).filter(([, v]) => v)),
      signed: hasSignature(doc),
      form_fields: fields.slice(0, 200),
      ...(fields.length > 200 ? { form_fields_total: fields.length } : {}),
    },
  };
};

export const extractText: Job<{ pages?: string }> = async ([file], { pages }) => {
  await openUnlocked(file!);
  // pdf.js takes ownership of the bytes it receives.
  const doc = await getDocumentProxy(file!.slice());
  if (doc.numPages < 1) throw new Error('This PDF is damaged: its number of pages is wrong.');
  const wanted = parsePages(pages, doc.numPages);
  const out: { page: number; text: string; truncated?: true }[] = [];
  let size = 0;
  let next: string | undefined;
  for (const [i, index] of wanted.entries()) {
    const content = await (await doc.getPage(index + 1)).getTextContent();
    const text = content.items.map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join('');
    if (out.length && size + text.length > TEXT_LIMIT) {
      next = compact(wanted.slice(i));
      break;
    }
    size += text.length;
    out.push({ page: index + 1, text: text.slice(0, TEXT_LIMIT * 4), ...(text.length > TEXT_LIMIT * 4 ? { truncated: true as const } : {}) });
  }
  const empty = out.filter((p) => !p.text.trim()).length;
  return {
    data: {
      total_pages: doc.numPages,
      pages: out,
      ...(next ? { next_pages: next } : {}),
      ...(empty ? { note: `${empty} of these pages have no text that can be read. They are blank, or scanned images, or use a font this server cannot decode (some Chinese, Japanese and Korean files).` } : {}),
    },
  };
};

/** [4, 5, 6, 9] gives "5-7,10". */
function compact(indexes: number[]): string {
  const ranges: [number, number][] = [];
  for (const i of indexes) {
    const last = ranges.at(-1);
    if (last && last[1] === i - 1) last[1] = i;
    else ranges.push([i, i]);
  }
  return ranges.map(([a, b]) => (a === b ? `${a + 1}` : `${a + 1}-${b + 1}`)).join(',');
}

export const merge: Job = async (files) => {
  const sources = [];
  const warnings = new Set<string>();
  for (const [i, file] of files.entries()) {
    const doc = await openUnlocked(file).catch((error: Error) => { throw new Error(`File ${i + 1}: ${error.message}`); });
    const pages = doc.getPageIndices();
    [...copyWarnings(doc), ...isolatePages(doc, pages)].forEach((w) => warnings.add(w));
    sources.push({ doc, pages });
  }
  if (sources.reduce((sum, s) => sum + s.pages.length, 0) > MAX_PAGES) throw new Error(`Too many pages: the limit is ${MAX_PAGES}.`);
  const { bytes, pages } = await copy(sources);
  return { parts: [{ suffix: 'merged', ext: '.pdf', bytes, info: { pages } }], warnings: [...warnings] };
};

export const extractPages: Job<{ pages: string }> = async ([file], options) => {
  const doc = await openUnlocked(file!);
  const selection = parsePages(options.pages, doc.getPageCount());
  const warnings = [...copyWarnings(doc), ...isolatePages(doc, selection)];
  const { bytes, pages } = await copy([{ doc, pages: selection }]);
  return { parts: [{ suffix: 'pages', ext: '.pdf', bytes, info: { pages } }], warnings };
};

export const split: Job<{ pages_per_file: number }> = async ([file], { pages_per_file: size }) => {
  const doc = await openUnlocked(file!);
  const total = doc.getPageCount();
  if (Math.ceil(total / size) > MAX_PARTS) throw new Error(`This would create more than ${MAX_PARTS} files. Use a larger pages_per_file.`);
  const warnings = [...copyWarnings(doc), ...isolatePages(doc, doc.getPageIndices())];
  const parts = [];
  const digits = String(total).length;
  const label = (page: number) => String(page).padStart(digits, '0');
  for (let from = 0; from < total; from += size) {
    const selection = doc.getPageIndices().slice(from, from + size);
    const { bytes, pages } = await copy([{ doc, pages: selection }]);
    parts.push({ suffix: `p${label(from + 1)}${pages > 1 ? `-${label(from + pages)}` : ''}`, ext: '.pdf', bytes, info: { pages } });
  }
  return { parts, warnings };
};

/** The chosen pages, once each: a document may list the same page twice. */
function chosen(doc: PDFDocument, spec: string | undefined): [number, PDFPage][] {
  const found = new Map<PDFRef, [number, PDFPage]>();
  for (const i of parsePages(spec, doc.getPageCount())) {
    const page = doc.getPage(i);
    if (!found.has(page.ref)) found.set(page.ref, [i, page]);
  }
  return [...found.values()];
}

export const rotate: Job<{ angle: number; pages?: string }> = async ([file], { angle, pages }) => {
  const doc = await openUnlocked(file!);
  for (const [, page] of chosen(doc, pages)) page.setRotation(degrees((view(page).angle + angle) % 360));
  return pdf(doc, 'rotated');
};

export const pageNumbers: Job<{ format: string; start: number; pages?: string; position: string }> = async ([file], options) => {
  const doc = await openUnlocked(file!);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const last = options.start + doc.getPageCount() - 1;
  const size = 10;
  const margin = 24;
  for (const [i, page] of chosen(doc, options.pages)) {
    const { width, at, angle } = view(page);
    const text = options.format.replaceAll('{page}', String(options.start + i)).replaceAll('{total}', String(last));
    const length = widthOf(font, text, size);
    const u = { left: margin, center: (width - length) / 2, right: width - margin - length }[options.position]!;
    page.drawText(text, { ...at(u, margin), size, font, rotate: degrees(angle), color: rgb(0.2, 0.2, 0.2) });
  }
  return pdf(doc, 'numbered');
};

export const watermark: Job<{ text: string; opacity: number; pages?: string }> = async ([file], { text, opacity, pages }) => {
  const doc = await openUnlocked(file!);
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const unit = widthOf(font, text, 1);
  for (const [, page] of chosen(doc, pages)) {
    const { width, height, at, angle } = view(page);
    const tilt = Math.atan2(height, width);
    const size = Math.min((0.65 * Math.hypot(width, height)) / unit, height / 4);
    const [dx, dy] = [(unit * size) / 2, size * 0.35];
    // From the center of the page back to where the text starts, along the tilted line.
    const u = width / 2 - dx * Math.cos(tilt) + dy * Math.sin(tilt);
    const v = height / 2 - dx * Math.sin(tilt) - dy * Math.cos(tilt);
    page.drawText(text, { ...at(u, v), size, font, opacity, rotate: degrees(angle + (tilt * 180) / Math.PI), color: rgb(0.5, 0.5, 0.5) });
  }
  return pdf(doc, 'watermark');
};

export const fillForm: Job<{ fields: Record<string, string | boolean | string[]> }> = async ([file], { fields }) => {
  const doc = await openUnlocked(file!);
  const known = formFields(doc).map((f) => f.name);
  if (!known.length) throw new Error('This PDF has no form to fill in.');
  const warnings = editWarnings(doc);
  const form = doc.getForm();
  for (const [name, value] of Object.entries(fields)) {
    if (!known.includes(name)) throw new Error(`There is no field named "${name}". Fields: ${known.slice(0, 100).join(', ')}`);
    const field = form.getField(name);
    if (field instanceof PDFCheckBox && boxOptions(field).length > 1) {
      const options = boxOptions(field);
      if (value !== false && (typeof value !== 'string' || !options.includes(value))) throw new Error(`Choose a value for "${name}" among: ${options.join(', ')}. Or false for none.`);
      const state = n(value === false ? 'Off' : value);
      field.acroField.dict.set(n('V'), state);
      for (const widget of field.acroField.getWidgets()) widget.setAppearanceState(widget.getOnValue() === state ? state : n('Off'));
    } else if (field instanceof PDFCheckBox) {
      if (typeof value !== 'boolean') throw new Error(`The field "${name}" is a checkbox: use true or false.`);
      if (value) field.check(); else field.uncheck();
    } else if (field instanceof PDFTextField) {
      if (typeof value !== 'string') throw new Error(`The field "${name}" expects text.`);
      const max = field.getMaxLength();
      if (max !== undefined && value.length > max) throw new Error(`The field "${name}" accepts ${max} characters at most.`);
      widthOf(form.getDefaultFont(), value.replace(/[\r\n\t]/g, ' '), 1);
      field.setText(value);
    } else if (field instanceof PDFRadioGroup || field instanceof PDFDropdown || field instanceof PDFOptionList) {
      const wanted = typeof value === 'boolean' ? [] : [value].flat();
      const options = field.getOptions();
      const free = field instanceof PDFDropdown && field.isEditable();
      if (value === true || (!free && wanted.some((c) => !options.includes(c)))) throw new Error(`Choose a value for "${name}" among: ${options.join(', ')}. Or false for none.`);
      wanted.forEach((c) => widthOf(form.getDefaultFont(), c, 1));
      if (!wanted.length) field.clear();
      else if (field instanceof PDFRadioGroup) field.select(wanted[0]!);
      else field.select(wanted);
    } else {
      throw new Error(`The field "${name}" cannot be filled in here (button or signature).`);
    }
    // Only the fields filled in here are drawn again: another one may hold letters that cannot be written.
    if (field.needsAppearancesUpdate()) field.defaultUpdateAppearances(form.getDefaultFont());
  }
  return pdf(doc, 'filled', warnings);
};

export const removeMetadata: Job = async ([file]) => {
  const doc = await openUnlocked(file!);
  const { context } = doc;
  const warnings = editWarnings(doc);
  delete context.trailerInfo.Info;
  delete context.trailerInfo.ID;
  const isMetadata = (value: unknown) => value instanceof PDFStream && value.dict.lookup(n('Type')) === n('Metadata');
  const seen = new Set<PDFObject>();
  const todo: PDFObject[] = [context.trailerInfo.Root!];
  while (todo.length) {
    const item = todo.pop()!;
    if (seen.has(item)) continue;
    seen.add(item);
    if (item instanceof PDFRef) {
      const value = context.lookup(item);
      if (value) todo.push(value);
    } else if (item instanceof PDFArray) {
      for (const value of item.asArray()) todo.push(value);
    } else if (item instanceof PDFStream) {
      todo.push(item.dict);
    } else if (item instanceof PDFDict) {
      for (const key of ['Metadata', 'PieceInfo', 'LastModified', 'CreatorInfo']) item.delete(n(key));
      for (const [key, value] of item.entries()) {
        if (isMetadata(context.lookup(value))) item.delete(key); else todo.push(value);
      }
    }
  }
  // Taking the links away is not enough: every object still in the document would be written to the
  // file, including what earlier versions of the file left behind.
  for (const [ref] of context.enumerateIndirectObjects()) if (!seen.has(ref)) context.delete(ref);
  return pdf(doc, 'clean', warnings);
};

const PAPER = { a4: [595.28, 841.89], letter: [612, 792] } as const;

export const fromImages: Job<{ page_size: 'a4' | 'letter' | 'image'; margin_mm: number }> = async (files, options) => {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const margin = (options.margin_mm * 72) / 25.4;
  const warnings = new Set<string>();
  for (const [i, file] of files.entries()) {
    const input = { limitInputPixels: 100_000_000 };
    const unreadable = () => { throw new Error(`File ${i + 1} is not an image that can be read.`); };
    const meta = await sharp(file, input).metadata().catch(unreadable);
    // The pages of a scanned TIFF are all wanted; the frames of an animation are not.
    const count = meta.format === 'tiff' ? meta.pages ?? 1 : 1;
    if ((meta.pages ?? 1) > count) warnings.add('Only the first frame of an animated image was kept.');
    if (doc.getPageCount() + count > MAX_PAGES) throw new Error(`Too many pages: the limit is ${MAX_PAGES}.`);
    for (let page = 0; page < count; page += 1) {
      const { data, info: size } = await sharp(file, { ...input, page }).autoOrient().flatten({ background: '#fff' })
        .toColourspace('srgb').jpeg({ quality: 92, chromaSubsampling: '4:4:4' }).toBuffer({ resolveWithObject: true }).catch(unreadable);
      const image = await doc.embedJpg(data);
      const landscape = size.width > size.height;
      // Without a paper size, one pixel counts for 1/96 inch, as on a screen.
      const paper = options.page_size === 'image' ? [size.width * 0.75 + 2 * margin, size.height * 0.75 + 2 * margin] : [...PAPER[options.page_size]].sort((a, b) => (landscape ? b - a : a - b));
      const scale = Math.min((paper[0]! - 2 * margin) / size.width, (paper[1]! - 2 * margin) / size.height);
      const [width, height] = [size.width * scale, size.height * scale];
      doc.addPage([paper[0]!, paper[1]!]).drawImage(image, { x: (paper[0]! - width) / 2, y: (paper[1]! - height) / 2, width, height });
    }
  }
  return pdf(doc, 'images', [...warnings]);
};
