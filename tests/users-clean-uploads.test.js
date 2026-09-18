import { afterEach, describe, expect, test } from '@jest/globals';
import os from 'node:os';
import path from 'node:path';
import { promises as fsPromises } from 'node:fs';

import { UPLOADS_DIRECTORY } from '../src/constants.js';
import { cleanUploads } from '../src/users.js';

let temporaryRoot = '';
const originalDataRoot = global.DATA_ROOT;

afterEach(async () => {
    global.DATA_ROOT = originalDataRoot;
    if (temporaryRoot) {
        await fsPromises.rm(temporaryRoot, { recursive: true, force: true });
        temporaryRoot = '';
    }
});

describe('cleanUploads', () => {
    test('removes both temporary files and chunk-upload directories', async () => {
        temporaryRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lorestage-clean-uploads-'));
        global.DATA_ROOT = temporaryRoot;
        const uploadsRoot = path.join(temporaryRoot, UPLOADS_DIRECTORY);
        const chunkDirectory = path.join(uploadsRoot, 'user-backup-chunks', 'owner', 'upload');
        await fsPromises.mkdir(chunkDirectory, { recursive: true });
        await fsPromises.writeFile(path.join(uploadsRoot, 'multer-file'), 'temporary');
        await fsPromises.writeFile(path.join(chunkDirectory, 'part-0000'), 'chunk');

        cleanUploads();

        await expect(fsPromises.readdir(uploadsRoot)).resolves.toEqual([]);
    });
});
