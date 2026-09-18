import { afterEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promises as fsPromises } from 'node:fs';

import archiver from 'archiver';

import { USER_DIRECTORY_TEMPLATE } from '../src/constants.js';
import { restoreUserBackupArchive } from '../src/endpoints/users-private.js';
import { initStorage } from '../src/storage/index.js';
import { normalizeUserBackupSelection } from '../src/users.js';

const temporaryRoots = [];

async function makeTemporaryRoot() {
    const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lorestage-st-restore-'));
    temporaryRoots.push(root);
    return root;
}

function buildUserDirectories(root) {
    return Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, relativePath]) => [
        key,
        path.join(root, relativePath),
    ]));
}

async function createArchive(archivePath, entries) {
    const archive = archiver('zip');
    const output = fs.createWriteStream(archivePath);
    const completed = new Promise((resolve, reject) => {
        output.on('close', resolve);
        output.on('error', reject);
        archive.on('error', reject);
    });
    archive.pipe(output);
    for (const [entryName, contents] of Object.entries(entries)) {
        archive.append(contents, { name: entryName });
    }
    await archive.finalize();
    await completed;
}

afterEach(async () => {
    await Promise.all(temporaryRoots.splice(0).map(root => fsPromises.rm(root, { recursive: true, force: true })));
});

describe('SillyTavern user data ZIP compatibility', () => {
    test('restores both official archive-root paths and a manually zipped default-user directory', async () => {
        for (const prefix of ['', 'default-user/']) {
            const root = await makeTemporaryRoot();
            const archivePath = path.join(root, 'default-user-backup.zip');
            const targetRoot = path.join(root, 'target-user');
            const directories = buildUserDirectories(targetRoot);
            // Restore now goes through the storage layer, which the server
            // initializes at startup; do the same for the test.
            initStorage({ directoriesByHandle: () => directories });
            const entries = {
                [`${prefix}settings.json`]: '{"username":"ST User"}',
                [`${prefix}characters/Test Character.png`]: 'character-card',
                [`${prefix}chats/Test Character/chat.jsonl`]: '{"mes":"hello"}\n',
                [`${prefix}worlds/Test Lore.json`]: '{"entries":{}}',
                [`${prefix}User Avatars/persona.png`]: 'persona-image',
                [`${prefix}extensions/example/manifest.json`]: '{"display_name":"Example"}',
                [`${prefix}image-metadata.json`]: '{"version":1,"images":{},"folders":[{"id":"folder-1","name":"Favorites","thumbnailFile":"bg.png"}]}',
                [`${prefix}content.log`]: 'settings.json\n',
                [`${prefix}stats.json`]: '{"not":"selected"}',
            };
            await createArchive(archivePath, entries);

            const selection = normalizeUserBackupSelection({});
            const result = await restoreUserBackupArchive(archivePath, directories, selection, 'merge');

            expect(result.restoredCount).toBe(7);
            expect(result.failedCount).toBe(0);
            expect(result.skippedCount).toBe(2);
            expect(result.preflight.sampleSkippedEntries).toEqual(expect.arrayContaining([
                expect.objectContaining({ entry: `${prefix}content.log`, reason: 'generated_content_index_not_restored' }),
                expect.objectContaining({ entry: `${prefix}stats.json`, reason: 'derived_statistics_not_restored' }),
            ]));
            await expect(fsPromises.readFile(path.join(targetRoot, 'settings.json'), 'utf8')).resolves.toBe('{"username":"ST User"}');
            await expect(fsPromises.readFile(path.join(targetRoot, 'characters/Test Character.png'), 'utf8')).resolves.toBe('character-card');
            await expect(fsPromises.readFile(path.join(targetRoot, 'chats/Test Character/chat.jsonl'), 'utf8')).resolves.toContain('hello');
            await expect(fsPromises.readFile(path.join(targetRoot, 'worlds/Test Lore.json'), 'utf8')).resolves.toContain('entries');
            await expect(fsPromises.readFile(path.join(targetRoot, 'User Avatars/persona.png'), 'utf8')).resolves.toBe('persona-image');
            await expect(fsPromises.readFile(path.join(targetRoot, 'extensions/example/manifest.json'), 'utf8')).resolves.toContain('Example');
            await expect(fsPromises.readFile(path.join(targetRoot, 'image-metadata.json'), 'utf8')).resolves.toContain('Favorites');
            await expect(fsPromises.stat(path.join(targetRoot, 'content.log'))).rejects.toMatchObject({ code: 'ENOENT' });
            await expect(fsPromises.stat(path.join(targetRoot, 'stats.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        }
    });
});
