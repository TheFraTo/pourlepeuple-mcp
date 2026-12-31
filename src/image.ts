import sharp from 'sharp';
import { encode as encodeQr, renderSVG } from 'uqr';
import type { Job } from './jobs.js';

const INPUT = { limitInputPixels: 100_000_000 };
const UNREADABLE = 'This file is not an image that can be read (JPEG, PNG, WebP, AVIF, GIF, TIFF or SVG), or it is too large.';

export type ImageFormat = 'jpeg' | 'png' | 'webp' | 'avif';

export const info: Job = async ([file]) => {
  const meta = await sharp(file!, INPUT).metadata().catch(() => { throw new Error(UNREADABLE); });
  const upright = meta.autoOrient;
  return {
    data: {
      format: meta.format, width: upright.width, height: upright.height, transparency: meta.hasAlpha,
      ...(meta.pages && meta.pages > 1 ? { frames: meta.pages } : {}), has_exif: Boolean(meta.exif),
    },
  };
};

export const convert: Job<{
  format: ImageFormat; max_width?: number; max_height?: number; quality?: number; max_size_kb?: number; keep_metadata: boolean;
}> = async ([file], options) => {
  const { format } = options;
  const limit = options.max_size_kb ? options.max_size_kb * 1024 : Infinity;
  if (limit < Infinity && format === 'png') throw new Error('PNG has no quality setting to reach a size. Use jpeg, webp or avif, or reduce max_width.');
  const meta = await sharp(file!, INPUT).metadata().catch(() => { throw new Error(UNREADABLE); });

  let base = sharp(file!, INPUT).autoOrient();
  if (options.max_width || options.max_height) {
    base = base.resize({ ...(options.max_width ? { width: options.max_width } : {}), ...(options.max_height ? { height: options.max_height } : {}), fit: 'inside', withoutEnlargement: true });
  }
  if (format === 'jpeg') base = base.flatten({ background: '#fff' });
  if (options.keep_metadata) base = base.keepExif().keepIccProfile();
  const encode = (quality: number) => base.clone().toFormat(format, format === 'png' ? {} : { quality })
    .toBuffer({ resolveWithObject: true }).catch(() => {
      if (Math.max(meta.width, meta.height) > 16_383 && (format === 'webp' || format === 'avif')) throw new Error(`An image in ${format} cannot be larger than 16383 pixels on a side. Use max_width, max_height or another format.`);
      throw new Error(UNREADABLE);
    });

  let best = await encode(options.quality ?? 80);
  if (best.info.size > limit) {
    let [low, high] = [20, (options.quality ?? 80) - 1];
    let found: typeof best | undefined;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const attempt = await encode(middle);
      if (attempt.info.size <= limit) [found, low] = [attempt, middle + 1];
      else high = middle - 1;
    }
    if (!found) throw new Error(`This image cannot go under ${options.max_size_kb} KB at ${best.info.width} × ${best.info.height}. Use a smaller max_width.`);
    best = found;
  }
  return {
    parts: [{ suffix: 'converted', ext: format === 'jpeg' ? '.jpg' : `.${format}`, bytes: best.data, info: { width: best.info.width, height: best.info.height } }],
    warnings: meta.pages && meta.pages > 1 ? [`Only the first of the ${meta.pages} pages or frames of this image was kept.`] : [],
  };
};

export const qr: Job<{ text: string; size: number; svg: boolean }> = async (_files, { text, size, svg }) => {
  const settings = { ecc: 'M', border: 4 } as const;
  let squares: boolean[][];
  try {
    squares = encodeQr(text, settings).data;
  } catch {
    throw new Error('This text is too long for a QR code. Use a shorter text or a link.');
  }
  if (svg) return { parts: [{ suffix: 'qr', ext: '.svg', bytes: new TextEncoder().encode(renderSVG(text, settings)), info: {} }], warnings: [] };
  // Every square gets the same whole number of pixels: uneven squares cannot be read.
  const side = squares.length;
  const scale = Math.floor(size / side);
  if (scale < 2) throw new Error(`This text is long: its QR code would not be readable at this size. Use a size of ${side * 3} or more, or a shorter text.`);
  const pixels = Buffer.from(squares.flat().map((dark) => (dark ? 0 : 255)));
  const before = Math.floor((size - side * scale) / 2);
  const after = size - side * scale - before;
  const data = await sharp(pixels, { raw: { width: side, height: side, channels: 1 } })
    .resize(side * scale, side * scale, { kernel: 'nearest' })
    .extend({ top: before, left: before, bottom: after, right: after, background: '#fff' }).png().toBuffer();
  return { parts: [{ suffix: 'qr', ext: '.png', bytes: data, info: { width: size, height: size } }], warnings: [] };
};
