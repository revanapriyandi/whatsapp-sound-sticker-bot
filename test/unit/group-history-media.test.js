'use strict';

const assert = require('node:assert/strict');
const { createDecipheriv, createHash, createHmac, hkdfSync } = require('node:crypto');
const { access, readFile } = require('node:fs/promises');
const test = require('node:test');
const { MEDIA_PATH_MAP, proto } = require('@whiskeysockets/baileys');
const { prepareGroupHistoryMedia } = require('../../src/whatsapp/group-history-media');

const archive = Buffer.from('offline history fixture');
const metadata = { historyReceivers: ['110000001@lid'], oldestMessageTimestamp: 1700000000, messageCount: 1 };

test('prepares a history bundle and uses the group-history media route', async () => {
    let encrypted;
    let tempFile;
    const message = await prepareGroupHistoryMedia(archive, metadata, async (file, options) => {
        tempFile = file;
        encrypted = await readFile(file);
        assert.equal(options.mediaType, 'group-history');
        assert.equal(MEDIA_PATH_MAP[options.mediaType], '/mms/group-history');
        assert.equal(options.fileEncSha256B64, createHash('sha256').update(encrypted).digest('base64'));
        return { directPath: '/offline-fixture' };
    });

    const result = proto.Message.decode(proto.Message.encode(message).finish());
    const bundle = result.messageHistoryBundle;
    assert.ok(bundle);
    assert.equal(result.documentMessage, null);
    assert.equal(bundle.mimetype, 'application/protobuf');
    assert.equal(bundle.directPath, '/offline-fixture');
    assert.deepEqual(bundle.messageHistoryMetadata.historyReceivers, metadata.historyReceivers);
    assert.equal(Number(bundle.messageHistoryMetadata.oldestMessageTimestamp), metadata.oldestMessageTimestamp);
    assert.equal(Number(bundle.messageHistoryMetadata.messageCount), metadata.messageCount);
    assert.deepEqual(Buffer.from(bundle.fileSha256), createHash('sha256').update(archive).digest());

    const keys = Buffer.from(hkdfSync('sha256', bundle.mediaKey, Buffer.alloc(0), 'Group History', 80));
    const iv = keys.subarray(0, 16);
    const ciphertext = encrypted.subarray(0, -10);
    const mac = createHmac('sha256', keys.subarray(48, 80)).update(iv).update(ciphertext).digest().subarray(0, 10);
    assert.deepEqual(encrypted.subarray(-10), mac);
    const decipher = createDecipheriv('aes-256-cbc', keys.subarray(16, 48), iv);
    assert.deepEqual(Buffer.concat([decipher.update(ciphertext), decipher.final()]), archive);
    await assert.rejects(access(tempFile), { code: 'ENOENT' });
});

test('rejects invalid archive or recipient metadata before contacting the uploader', async () => {
    let calls = 0;
    const upload = async () => { calls++; };
    await assert.rejects(prepareGroupHistoryMedia(Buffer.alloc(0), metadata, upload), /empty archive/i);
    for (const overrides of [
        { historyReceivers: [] },
        { historyReceivers: ['123@g.us'] },
        { historyReceivers: ['110000001@lid', '110000001@lid'] },
        { oldestMessageTimestamp: 1700000000000 },
        { messageCount: 0 }
    ]) {
        await assert.rejects(prepareGroupHistoryMedia(archive, { ...metadata, ...overrides }, upload), /invalid history metadata/i);
    }
    assert.equal(calls, 0);
});

test('cleans up its encrypted file after an upload error', async () => {
    let tempFile;
    await assert.rejects(prepareGroupHistoryMedia(archive, metadata, async (file) => {
        tempFile = file;
        throw new Error('simulated upload failure');
    }), /simulated upload failure/);
    await assert.rejects(access(tempFile), { code: 'ENOENT' });
});
