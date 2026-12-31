import { parentPort, workerData } from 'node:worker_threads';
import * as image from './image.js';
import type { Job } from './jobs.js';
import * as pdf from './pdf.js';

const jobs = {
  pdf_info: pdf.info, pdf_extract_text: pdf.extractText, pdf_merge: pdf.merge, pdf_extract_pages: pdf.extractPages, pdf_split: pdf.split,
  pdf_rotate: pdf.rotate, pdf_add_page_numbers: pdf.pageNumbers, pdf_watermark: pdf.watermark, pdf_fill_form: pdf.fillForm,
  pdf_remove_metadata: pdf.removeMetadata, images_to_pdf: pdf.fromImages, image_info: image.info, image_convert: image.convert, qr_create: image.qr,
};
export type JobName = keyof typeof jobs;

const { name, files, options } = workerData as { name: JobName; files: Uint8Array[]; options: object };
try {
  parentPort!.postMessage({ result: await (jobs[name] as Job)(files, options) });
} catch (error) {
  parentPort!.postMessage({ error: (error as Error).message || 'The operation failed.' });
}
