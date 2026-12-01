'use strict';

const { createCipheriv, createHash, createHmac, hkdfSync, randomBytes } = require('node:crypto');
const { mkdtemp, rm, rmdir, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { MEDIA_PATH_MAP, proto } = require('@whiskeysockets/baileys');

const MEDIA_TYPE = 'group-history';
const MEDIA_PATH = '/mms/group-history';
const KEY_CONTEXT = 'Group History';
const USER_JID = /^\d+@(?:lid|s\.whatsapp\.net)$/;

/**
 * Prepare an already serialized history archive. The caller owns authorization
 * and recipient eligibility. No message is relayed by this function.
 */
async function prepareGroupHistoryMedia(archive, metadata, upload) {
    if (!Buffer.isBuffer(archive) || archive.length === 0) {
        throw new TypeError('Expected a nonempty archive Buffer');
    }
    const { historyReceivers, oldestMessageTimestamp, messageCount } = metadata ?? {};
    const receivers = Array.isArray(historyReceivers) ? [...historyReceivers] : [];
    const now = Math.floor(Date.now() / 1000);
    if (receivers.length === 0 || receivers.some(jid => typeof jid !== 'string' || !USER_JID.test(jid)) ||
        new Set(receivers).size !== receivers.length ||
        !Number.isSafeInteger(oldestMessageTimestamp) || oldestMessageTimestamp < 1 || oldestMessageTimestamp > now ||
        !Number.isSafeInteger(messageCount) || messageCount < 1 || messageCount > 100) {
        throw new TypeError('Invalid history metadata');
    }
    if (typeof upload !== 'function') throw new TypeError('Expected a group history uploader');

    MEDIA_PATH_MAP[MEDIA_TYPE] ??= MEDIA_PATH;
    if (MEDIA_PATH_MAP[MEDIA_TYPE] !== MEDIA_PATH) {
        throw new Error('Baileys already defines a different group history media path');
    }

    // Baileys wraps ordinary media HKDF contexts in "WhatsApp … Keys".
    // Group history uses the literal context from the WhatsApp media type table.
    const mediaKey = randomBytes(32);
    const keys = Buffer.from(hkdfSync('sha256', mediaKey, Buffer.alloc(0), KEY_CONTEXT, 80));
    const iv = keys.subarray(0, 16);
    const cipher = createCipheriv('aes-256-cbc', keys.subarray(16, 48), iv);
    const ciphertext = Buffer.concat([cipher.update(archive), cipher.final()]);
    const mac = createHmac('sha256', keys.subarray(48, 80)).update(iv).update(ciphertext).digest().subarray(0, 10);
    const encrypted = Buffer.concat([ciphertext, mac]);
    const fileSha256 = createHash('sha256').update(archive).digest();
    const fileEncSha256 = createHash('sha256').update(encrypted).digest();

    const directory = await mkdtemp(join(tmpdir(), 'wa-group-history-'));
    const encFilePath = join(directory, 'bundle.enc');
    try {
        await writeFile(encFilePath, encrypted, { mode: 0o600 });
        const uploaded = await upload(encFilePath, {
            mediaType: MEDIA_TYPE,
            fileEncSha256B64: fileEncSha256.toString('base64')
        });
        const directPath = uploaded?.directPath;
        if (typeof directPath !== 'string' || !directPath.startsWith('/') || directPath.startsWith('//')) {
            throw new Error('Group history uploader did not return a valid direct path');
        }
        return proto.Message.fromObject({
            messageHistoryBundle: {
                mimetype: 'application/protobuf',
                mediaKey,
                fileSha256,
                fileEncSha256,
                directPath,
                mediaKeyTimestamp: now,
                messageHistoryMetadata: { historyReceivers: receivers, oldestMessageTimestamp, messageCount }
            }
        });
    } finally {
        await rm(encFilePath, { force: true });
        await rmdir(directory);
    }
}

module.exports = { prepareGroupHistoryMedia };
