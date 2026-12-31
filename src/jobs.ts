/** What a job gives back: data to read, or new files to write. A job never touches the disk. */
export interface JobResult {
  data?: Record<string, unknown>;
  parts?: { suffix: string; ext: string; bytes: Uint8Array; info: Record<string, number> }[];
  warnings?: string[];
}
export type Job<Options = object> = (files: Uint8Array[], options: Options) => Promise<JobResult>;
