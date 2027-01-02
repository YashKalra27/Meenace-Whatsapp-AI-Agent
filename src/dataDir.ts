import path from 'path';

/** Where Meenace keeps its files: the DATA_DIR setting, or data/ in the folder it was started from. */
export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
