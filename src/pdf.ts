import {
  degrees, PDFArray, PDFCheckBox, PDFDict, PDFDocument, PDFDropdown, PDFHexString, PDFName, PDFNumber, PDFOptionList, PDFRadioGroup, PDFRef,
  PDFStream, PDFString, PDFTextField, rgb, StandardFonts, type PDFFont, type PDFPage,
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

/** A small file can cite the same group of pages again and again, and claim billions of pages. */
function countPages(doc: PDFDocument): void {
  let nodes = 0;
  try {
    doc.catalog.Pages().traverse(() => {
      nodes += 1;
      if (nodes > MAX_PAGES * 2) throw new RangeError();
    });
  } catch (error) {
    if (error instanceof RangeError) throw new Error(`This PDF has too many pages (the limit is ${MAX_PAGES}).`);
    throw new Error('This PDF is damaged: its list of pages cannot be read.');
  }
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

/**
 * Cuts what ties a page to the others.
 *
 * pdf-lib copies everything a page refers to. A simple "go to page 2" link would therefore put
 * the whole second page, unseen, inside a file that is supposed to hold only the first.
 */
function isolatePages(doc: PDFDocument): void {
  for (const page of doc.getPages()) {
    for (const key of ['B', 'AA', 'StructParents']) page.node.delete(n(key));
    const annots = page.node.lookup(n('Annots'));
    if (!(annots instanceof PDFArray)) continue;
    for (let i = 0; i < annots.size(); i += 1) {
      const annot = annots.lookup(i);
      if (!(annot instanceof PDFDict)) continue;
      detachField(annot);
      for (const key of ['P', 'Dest', 'AA', 'Parent', 'StructParent', 'IRT']) annot.delete(n(key));
      const popup = annot.lookup(n('Popup'));
      if (popup instanceof PDFDict) for (const key of ['P', 'Parent']) popup.delete(n(key));
      const action = annot.lookup(n('A'));
      if (!(action instanceof PDFDict)) continue;
      if (action.lookup(n('S')) === n('URI')) action.delete(n('Next'));
      else annot.delete(n('A'));
    }
  }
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
  const { x, y, width: w, height: h } = page.getCropBox();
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
    throw new Error('This text has characters that are not available. Only Latin letters, digits and common signs can be written.');
  }
}

function formFields(doc: PDFDocument) {
  if (!doc.catalog.get(n('AcroForm'))) return [];
  return doc.getForm().getFields().map((field) => {
    const name = field.getName();
    if (field instanceof PDFTextField) return { name, type: 'text', value: safe(() => field.getText()) ?? '' };
    if (field instanceof PDFCheckBox) return { name, type: 'checkbox', value: field.isChecked() };
    if (field instanceof PDFRadioGroup) return { name, type: 'radio', value: field.getSelected() ?? '', options: field.getOptions() };
    if (field instanceof PDFDropdown) return { name, type: 'dropdown', value: field.getSelected(), options: field.getOptions() };
    if (field instanceof PDFOptionList) return { name, type: 'list', value: field.getSelected(), options: field.getOptions() };
    return { name, type: 'other' };
  });
}

function safe<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

const pdf = async (doc: PDFDocument, suffix: string, warnings = editWarnings(doc)): Promise<JobResult> =>
  ({ parts: [{ suffix, ext: '.pdf', bytes: await doc.save(), info: { pages: doc.getPageCount() } }], warnings });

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
      ...(empty ? { note: `${empty} of these pages have no text. They are blank, or scanned images: this server cannot read text in images.` } : {}),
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
    copyWarnings(doc).forEach((w) => warnings.add(w));
    isolatePages(doc);
    sources.push({ doc, pages: doc.getPageIndices() });
  }
  if (sources.reduce((sum, s) => sum + s.pages.length, 0) > MAX_PAGES) throw new Error(`Too many pages: the limit is ${MAX_PAGES}.`);
  const { bytes, pages } = await copy(sources);
  return { parts: [{ suffix: 'merged', ext: '.pdf', bytes, info: { pages } }], warnings: [...warnings] };
};

export const extractPages: Job<{ pages: string }> = async ([file], options) => {
  const doc = await openUnlocked(file!);
  const selection = parsePages(options.pages, doc.getPageCount());
  const warnings = copyWarnings(doc);
  isolatePages(doc);
  const { bytes, pages } = await copy([{ doc, pages: selection }]);
  return { parts: [{ suffix: 'pages', ext: '.pdf', bytes, info: { pages } }], warnings };
};

export const split: Job<{ pages_per_file: number }> = async ([file], { pages_per_file: size }) => {
  const doc = await openUnlocked(file!);
  const total = doc.getPageCount();
  if (Math.ceil(total / size) > MAX_PARTS) throw new Error(`This would create more than ${MAX_PARTS} files. Use a larger pages_per_file.`);
  const warnings = copyWarnings(doc);
  isolatePages(doc);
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

export const rotate: Job<{ angle: number; pages?: string }> = async ([file], { angle, pages }) => {
  const doc = await openUnlocked(file!);
  for (const i of new Set(parsePages(pages, doc.getPageCount()))) {
    const page = doc.getPage(i);
    page.setRotation(degrees((view(page).angle + angle) % 360));
  }
  return pdf(doc, 'rotated');
};

export const pageNumbers: Job<{ format: string; start: number; pages?: string; position: string }> = async ([file], options) => {
  const doc = await openUnlocked(file!);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const last = options.start + doc.getPageCount() - 1;
  const size = 10;
  const margin = 24;
  for (const i of new Set(parsePages(options.pages, doc.getPageCount()))) {
    const page = doc.getPage(i);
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
  for (const i of new Set(parsePages(pages, doc.getPageCount()))) {
    const page = doc.getPage(i);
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
    if (field instanceof PDFCheckBox) {
      if (typeof value !== 'boolean') throw new Error(`The field "${name}" is a checkbox: use true or false.`);
      if (value) field.check(); else field.uncheck();
    } else if (field instanceof PDFTextField) {
      if (typeof value !== 'string') throw new Error(`The field "${name}" expects text.`);
      const max = field.getMaxLength();
      if (max !== undefined && value.length > max) throw new Error(`The field "${name}" accepts ${max} characters at most.`);
      widthOf(form.getDefaultFont(), value.replace(/[\r\n\t]/g, ' '), 1);
      field.setText(value);
    } else if (field instanceof PDFRadioGroup || field instanceof PDFDropdown || field instanceof PDFOptionList) {
      const chosen = typeof value === 'boolean' ? [] : [value].flat();
      const options = field.getOptions();
      if (!chosen.length || chosen.some((c) => !options.includes(c))) throw new Error(`Choose a value for "${name}" among: ${options.join(', ')}`);
      if (field instanceof PDFRadioGroup) field.select(chosen[0]!); else field.select(chosen);
    } else {
      throw new Error(`The field "${name}" cannot be filled in here (button or signature).`);
    }
  }
  return pdf(doc, 'filled', warnings);
};

export const removeMetadata: Job = async ([file]) => {
  const doc = await openUnlocked(file!);
  const { context } = doc;
  const warnings = editWarnings(doc);
  const isMetadata = (dict: PDFDict) => dict.lookup(n('Type')) === n('Metadata');
  // Taking the link away is not enough: every object still in the document is written to the file.
  if (context.trailerInfo.Info instanceof PDFRef) context.delete(context.trailerInfo.Info);
  delete context.trailerInfo.Info;
  delete context.trailerInfo.ID;
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (object instanceof PDFStream && isMetadata(object.dict)) {
      context.delete(ref);
      continue;
    }
    const dict = object instanceof PDFStream ? object.dict : object;
    if (!(dict instanceof PDFDict)) continue;
    for (const key of ['Metadata', 'PieceInfo', 'LastModified']) {
      const value = dict.get(n(key));
      if (value instanceof PDFRef) context.delete(value);
      dict.delete(n(key));
    }
  }
  return pdf(doc, 'clean', warnings);
};

const PAPER = { a4: [595.28, 841.89], letter: [612, 792] } as const;

export const fromImages: Job<{ page_size: 'a4' | 'letter' | 'image'; margin_mm: number }> = async (files, options) => {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const margin = (options.margin_mm * 72) / 25.4;
  for (const [i, file] of files.entries()) {
    const { data, info: size } = await sharp(file, { limitInputPixels: 100_000_000 }).autoOrient().flatten({ background: '#fff' })
      .toColourspace('srgb').jpeg({ quality: 92, chromaSubsampling: '4:4:4' }).toBuffer({ resolveWithObject: true })
      .catch(() => { throw new Error(`File ${i + 1} is not an image that can be read.`); });
    const image = await doc.embedJpg(data);
    const landscape = size.width > size.height;
    // Without a paper size, one pixel counts for 1/96 inch, as on a screen.
    const paper = options.page_size === 'image' ? [size.width * 0.75 + 2 * margin, size.height * 0.75 + 2 * margin] : [...PAPER[options.page_size]].sort((a, b) => (landscape ? b - a : a - b));
    const page = doc.addPage([paper[0]!, paper[1]!]);
    const scale = Math.min((paper[0]! - 2 * margin) / size.width, (paper[1]! - 2 * margin) / size.height);
    const [width, height] = [size.width * scale, size.height * scale];
    page.drawImage(image, { x: (paper[0]! - width) / 2, y: (paper[1]! - height) / 2, width, height });
  }
  return pdf(doc, 'images', []);
};
