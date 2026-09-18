import { afterEach, describe, expect, test } from '@jest/globals';
import os from 'node:os';
import path from 'node:path';
import { promises as fsPromises } from 'node:fs';

import {
    USER_BACKUP_CHUNK_BYTES,
    UserBackupChunkError,
    assembleBackupUpload,
    cleanupStaleBackupUploadSessions,
    getBackupChunkSessionPath,
    removeBackupUploadSession,
    storeBackupUploadChunk,
} from '../src/user-backup-chunks.js';

const UPLOAD_ID = '2d06c2b0-986e-4a16-9644-6fc47b62a4c6';
const temporaryRoots = [];

async function makeTemporaryRoot() {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lorestage-backup-chunks-'));
    temporaryRoots.push(root);
    return root;
}

afterEach(async () => {
    await Promise.all(temporaryRoots.splice(0).map(root => fsPromises.rm(root, { recursive: true, force: true })));
});

describe('chunked user backup uploads', () => {
    test('stores and reassembles a backup without changing its bytes', async () => {
        const dataRoot = await makeTemporaryRoot();
        const uploadPath = path.join(dataRoot, 'multer-upload');
        const contents = Buffer.from('PK\u0003\u0004example backup bytes');
        await fsPromises.writeFile(uploadPath, contents);

        const stored = await storeBackupUploadChunk({
            dataRoot,
            handle: 'default-user',
            uploadPath,
            originalName: 'default-user-backup.zip',
            fields: {
                uploadId: UPLOAD_ID,
                fileName: 'default-user-backup.zip',
                fileSize: String(contents.length),
                chunkIndex: '0',
                chunkCount: '1',
            },
        });

        expect(stored).toMatchObject({ chunkIndex: 0, chunkCount: 1, receivedBytes: contents.length });
        await expect(fsPromises.stat(uploadPath)).rejects.toMatchObject({ code: 'ENOENT' });

        const assembled = await assembleBackupUpload({ dataRoot, handle: 'default-user', uploadId: UPLOAD_ID });
        await expect(fsPromises.readFile(assembled.archivePath)).resolves.toEqual(contents);
        expect(assembled.manifest).toMatchObject({
            handle: 'default-user',
            fileName: 'default-user-backup.zip',
            fileSize: contents.length,
            chunkCount: 1,
        });

        await removeBackupUploadSession({ dataRoot, handle: 'default-user', uploadId: UPLOAD_ID });
        await expect(fsPromises.stat(assembled.sessionPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    test('rejects inconsistent client metadata before moving the uploaded chunk', async () => {
        const dataRoot = await makeTemporaryRoot();
        const uploadPath = path.join(dataRoot, 'multer-upload');
        await fsPromises.writeFile(uploadPath, 'short');

        await expect(storeBackupUploadChunk({
            dataRoot,
            handle: 'default-user',
            uploadPath,
            originalName: 'backup.zip',
            fields: {
                uploadId: UPLOAD_ID,
                fileName: 'backup.zip',
                fileSize: '6',
                chunkIndex: '0',
                chunkCount: '1',
            },
        })).rejects.toBeInstanceOf(UserBackupChunkError);
        await expect(fsPromises.readFile(uploadPath, 'utf8')).resolves.toBe('short');
    });

    test('assembles multiple chunks in their original order', async () => {
        const dataRoot = await makeTemporaryRoot();
        const fileSize = USER_BACKUP_CHUNK_BYTES + 5;
        const firstPath = path.join(dataRoot, 'multer-upload-0');
        const secondPath = path.join(dataRoot, 'multer-upload-1');
        await fsPromises.writeFile(firstPath, Buffer.alloc(USER_BACKUP_CHUNK_BYTES, 0x61));
        await fsPromises.writeFile(secondPath, 'omega');

        for (const [chunkIndex, uploadPath] of [[0, firstPath], [1, secondPath]]) {
            await storeBackupUploadChunk({
                dataRoot,
                handle: 'default-user',
                uploadPath,
                originalName: 'large-backup.zip',
                fields: {
                    uploadId: UPLOAD_ID,
                    fileName: 'large-backup.zip',
                    fileSize: String(fileSize),
                    chunkIndex: String(chunkIndex),
                    chunkCount: '2',
                },
            });
        }

        const assembled = await assembleBackupUpload({ dataRoot, handle: 'default-user', uploadId: UPLOAD_ID });
        await expect(fsPromises.stat(assembled.archivePath)).resolves.toMatchObject({ size: fileSize });
        const file = await fsPromises.open(assembled.archivePath, 'r');
        const tail = Buffer.alloc(5);
        await file.read(tail, 0, tail.length, USER_BACKUP_CHUNK_BYTES);
        await file.close();
        expect(tail.toString()).toBe('omega');
    });

    test('separates upload sessions by user and removes stale sessions', async () => {
        const dataRoot = await makeTemporaryRoot();
        const alicePath = getBackupChunkSessionPath(dataRoot, 'alice', UPLOAD_ID);
        const bobPath = getBackupChunkSessionPath(dataRoot, 'bob', UPLOAD_ID);
        expect(alicePath).not.toBe(bobPath);

        const uploadPath = path.join(dataRoot, 'multer-upload');
        await fsPromises.writeFile(uploadPath, 'zip');
        await storeBackupUploadChunk({
            dataRoot,
            handle: 'alice',
            uploadPath,
            originalName: 'backup.zip',
            fields: {
                uploadId: UPLOAD_ID,
                fileName: 'backup.zip',
                fileSize: '3',
                chunkIndex: '0',
                chunkCount: '1',
            },
        });

        const oldTime = new Date(Date.now() - (25 * 60 * 60 * 1000));
        await fsPromises.utimes(alicePath, oldTime, oldTime);
        await cleanupStaleBackupUploadSessions(dataRoot);
        await expect(fsPromises.stat(alicePath)).rejects.toMatchObject({ code: 'ENOENT' });
    });
});
