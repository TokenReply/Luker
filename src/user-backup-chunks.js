import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promises as fsPromises } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { UPLOADS_DIRECTORY } from './constants.js';

export const USER_BACKUP_CHUNK_BYTES = 16 * 1024 * 1024;
export const USER_BACKUP_MAX_ARCHIVE_BYTES = 8 * 1024 * 1024 * 1024;
export const USER_BACKUP_MAX_CHUNKS = Math.ceil(USER_BACKUP_MAX_ARCHIVE_BYTES / USER_BACKUP_CHUNK_BYTES);
export const USER_BACKUP_CHUNK_TTL_MS = 24 * 60 * 60 * 1000;

const UPLOAD_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const MANIFEST_FILE = 'upload.json';
const ASSEMBLED_FILE = 'archive.zip';

export class UserBackupChunkError extends Error {
    constructor(message, statusCode = 400) {
        super(message);
        this.name = 'UserBackupChunkError';
        this.statusCode = statusCode;
    }
}

function parseSafeInteger(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        throw new UserBackupChunkError(`Invalid ${name}.`);
    }
    return parsed;
}

function normalizeFileName(value) {
    const fileName = String(value || '').trim();
    if (!fileName || fileName.length > 255 || path.basename(fileName) !== fileName || !fileName.toLowerCase().endsWith('.zip')) {
        throw new UserBackupChunkError('Backup file must be a .zip archive.');
    }
    return fileName;
}

function normalizeUploadId(value) {
    const uploadId = String(value || '').trim();
    if (!UPLOAD_ID_PATTERN.test(uploadId)) {
        throw new UserBackupChunkError('Invalid backup upload ID.');
    }
    return uploadId.toLowerCase();
}

function getOwnerDirectoryName(handle) {
    return crypto.createHash('sha256').update(String(handle || '')).digest('hex').slice(0, 32);
}

function getBackupChunkRoot(dataRoot) {
    return path.resolve(dataRoot, UPLOADS_DIRECTORY, 'user-backup-chunks');
}

export function getBackupChunkSessionPath(dataRoot, handle, uploadIdInput) {
    const uploadId = normalizeUploadId(uploadIdInput);
    const ownerDirectory = getOwnerDirectoryName(handle);
    return path.join(getBackupChunkRoot(dataRoot), ownerDirectory, uploadId);
}

function getChunkFileName(index) {
    return `part-${String(index).padStart(4, '0')}`;
}

function normalizeChunkMetadata(input, actualChunkSize) {
    const uploadId = normalizeUploadId(input.uploadId);
    const fileName = normalizeFileName(input.fileName);
    const fileSize = parseSafeInteger(input.fileSize, 'backup file size', { min: 1, max: USER_BACKUP_MAX_ARCHIVE_BYTES });
    const chunkCount = parseSafeInteger(input.chunkCount, 'backup chunk count', { min: 1, max: USER_BACKUP_MAX_CHUNKS });
    const chunkIndex = parseSafeInteger(input.chunkIndex, 'backup chunk index', { min: 0, max: chunkCount - 1 });
    const expectedChunkCount = Math.ceil(fileSize / USER_BACKUP_CHUNK_BYTES);

    if (chunkCount !== expectedChunkCount) {
        throw new UserBackupChunkError('Backup chunk count does not match the file size.');
    }

    const expectedChunkSize = Math.min(USER_BACKUP_CHUNK_BYTES, fileSize - (chunkIndex * USER_BACKUP_CHUNK_BYTES));
    if (actualChunkSize !== expectedChunkSize) {
        throw new UserBackupChunkError(`Backup chunk ${chunkIndex + 1} has an unexpected size.`);
    }

    return { uploadId, fileName, fileSize, chunkCount, chunkIndex };
}

function assertManifestMatches(manifest, expected) {
    for (const key of ['uploadId', 'handle', 'fileName', 'fileSize', 'chunkCount']) {
        if (manifest?.[key] !== expected[key]) {
            throw new UserBackupChunkError('Backup upload metadata does not match the existing upload.');
        }
    }
}

function validateStoredManifest(manifest, handle, uploadId) {
    try {
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
            throw new Error('Invalid manifest object.');
        }
        const normalized = {
            ...manifest,
            uploadId: normalizeUploadId(manifest.uploadId),
            handle: String(manifest.handle || ''),
            fileName: normalizeFileName(manifest.fileName),
            fileSize: parseSafeInteger(manifest.fileSize, 'backup file size', { min: 1, max: USER_BACKUP_MAX_ARCHIVE_BYTES }),
            chunkCount: parseSafeInteger(manifest.chunkCount, 'backup chunk count', { min: 1, max: USER_BACKUP_MAX_CHUNKS }),
        };
        if (normalized.chunkCount !== Math.ceil(normalized.fileSize / USER_BACKUP_CHUNK_BYTES)) {
            throw new Error('Invalid manifest chunk count.');
        }
        assertManifestMatches(normalized, { ...normalized, uploadId, handle });
        return normalized;
    } catch (error) {
        if (error instanceof UserBackupChunkError && error.statusCode === 409) {
            throw error;
        }
        throw new UserBackupChunkError('Backup upload session is damaged. Please start the upload again.', 409);
    }
}

async function readManifest(sessionPath) {
    try {
        const text = await fsPromises.readFile(path.join(sessionPath, MANIFEST_FILE), 'utf8');
        return JSON.parse(text);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            throw new UserBackupChunkError('Backup upload session was not found. Please start the upload again.', 404);
        }
        if (error instanceof SyntaxError) {
            throw new UserBackupChunkError('Backup upload session is damaged. Please start the upload again.', 409);
        }
        throw error;
    }
}

async function writeManifest(sessionPath, manifest) {
    const manifestPath = path.join(sessionPath, MANIFEST_FILE);
    const temporaryPath = `${manifestPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fsPromises.writeFile(temporaryPath, JSON.stringify(manifest, null, 2), { mode: 0o600, flag: 'wx' });
    await fsPromises.rename(temporaryPath, manifestPath);
}

export async function storeBackupUploadChunk({ dataRoot, handle, uploadPath, originalName, fields }) {
    const chunkStat = await fsPromises.stat(uploadPath);
    if (!chunkStat.isFile()) {
        throw new UserBackupChunkError('Uploaded backup chunk is not a file.');
    }

    const metadata = normalizeChunkMetadata(fields, chunkStat.size);
    if (normalizeFileName(originalName) !== metadata.fileName) {
        throw new UserBackupChunkError('Uploaded backup chunk filename does not match the selected file.');
    }

    const sessionPath = getBackupChunkSessionPath(dataRoot, handle, metadata.uploadId);
    const ownerPath = path.dirname(sessionPath);
    await fsPromises.mkdir(ownerPath, { recursive: true, mode: 0o700 });

    let manifest;
    try {
        manifest = validateStoredManifest(await readManifest(sessionPath), handle, metadata.uploadId);
    } catch (error) {
        if (!(error instanceof UserBackupChunkError) || error.statusCode !== 404 || metadata.chunkIndex !== 0) {
            throw error;
        }

        await fsPromises.mkdir(sessionPath, { recursive: true, mode: 0o700 });
        manifest = {
            uploadId: metadata.uploadId,
            handle,
            fileName: metadata.fileName,
            fileSize: metadata.fileSize,
            chunkCount: metadata.chunkCount,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };
        await writeManifest(sessionPath, manifest);
    }

    assertManifestMatches(manifest, { ...metadata, handle });

    const destinationPath = path.join(sessionPath, getChunkFileName(metadata.chunkIndex));
    const incomingPath = `${destinationPath}.${crypto.randomBytes(6).toString('hex')}.incoming`;
    await fsPromises.rename(uploadPath, incomingPath);
    await fsPromises.rm(destinationPath, { force: true });
    await fsPromises.rename(incomingPath, destinationPath);

    manifest.updatedAt = new Date().toISOString();
    await writeManifest(sessionPath, manifest);
    await fsPromises.utimes(sessionPath, new Date(), new Date());

    return {
        uploadId: metadata.uploadId,
        chunkIndex: metadata.chunkIndex,
        chunkCount: metadata.chunkCount,
        receivedBytes: chunkStat.size,
    };
}

export async function assembleBackupUpload({ dataRoot, handle, uploadId }) {
    const normalizedUploadId = normalizeUploadId(uploadId);
    const sessionPath = getBackupChunkSessionPath(dataRoot, handle, normalizedUploadId);
    const manifest = validateStoredManifest(await readManifest(sessionPath), handle, normalizedUploadId);

    const partPaths = [];
    let totalBytes = 0;
    for (let index = 0; index < manifest.chunkCount; index++) {
        const partPath = path.join(sessionPath, getChunkFileName(index));
        let partStat;
        try {
            partStat = await fsPromises.stat(partPath);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                throw new UserBackupChunkError(`Backup upload is incomplete (missing chunk ${index + 1} of ${manifest.chunkCount}).`, 409);
            }
            throw error;
        }

        const expectedSize = Math.min(USER_BACKUP_CHUNK_BYTES, manifest.fileSize - (index * USER_BACKUP_CHUNK_BYTES));
        if (!partStat.isFile() || partStat.size !== expectedSize) {
            throw new UserBackupChunkError(`Backup upload chunk ${index + 1} is damaged. Please upload the file again.`, 409);
        }

        partPaths.push(partPath);
        totalBytes += partStat.size;
    }

    if (totalBytes !== manifest.fileSize) {
        throw new UserBackupChunkError('Backup upload size does not match the selected file.', 409);
    }

    const archivePath = path.join(sessionPath, ASSEMBLED_FILE);
    await fsPromises.rm(archivePath, { force: true });
    const source = Readable.from((async function* () {
        for (const partPath of partPaths) {
            for await (const chunk of fs.createReadStream(partPath)) {
                yield chunk;
            }
        }
    })());
    await pipeline(source, fs.createWriteStream(archivePath, { flags: 'wx', mode: 0o600 }));

    return { archivePath, manifest, sessionPath };
}

export async function removeBackupUploadSession({ dataRoot, handle, uploadId }) {
    const sessionPath = getBackupChunkSessionPath(dataRoot, handle, uploadId);
    await fsPromises.rm(sessionPath, { recursive: true, force: true });
    try {
        await fsPromises.rmdir(path.dirname(sessionPath));
    } catch {
        // The owner still has another upload, or another request removed it.
    }
}

export async function cleanupStaleBackupUploadSessions(dataRoot, now = Date.now()) {
    const rootPath = getBackupChunkRoot(dataRoot);
    let owners;
    try {
        owners = await fsPromises.readdir(rootPath, { withFileTypes: true });
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return;
        }
        throw error;
    }

    await Promise.all(owners.filter(entry => entry.isDirectory()).map(async (owner) => {
        const ownerPath = path.join(rootPath, owner.name);
        const sessions = await fsPromises.readdir(ownerPath, { withFileTypes: true }).catch(() => []);
        await Promise.all(sessions.filter(entry => entry.isDirectory()).map(async (session) => {
            const sessionPath = path.join(ownerPath, session.name);
            const stat = await fsPromises.stat(sessionPath).catch(() => null);
            if (stat && now - stat.mtimeMs > USER_BACKUP_CHUNK_TTL_MS) {
                await fsPromises.rm(sessionPath, { recursive: true, force: true });
            }
        }));
        await fsPromises.rmdir(ownerPath).catch(() => {});
    }));
}
