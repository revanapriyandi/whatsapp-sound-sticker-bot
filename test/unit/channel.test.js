'use strict';

const assert = require('node:assert/strict');
const { createCipheriv, createDecipheriv, createHash, createHmac } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { test } = require('node:test');
const { getMediaKeys, proto } = require('@whiskeysockets/baileys');
const { createChannelMode, parseCommand } = require('../../src/bot');
const { loadConfig } = require('../../src/config');
const { findBytesField, findVarint, parseRawFields } = require('../../src/protobuf');
const { attachAudioToSticker, installStickerAudioPatch, wrapSoundSticker } = require('../../src/sticker-audio-patch');
const { isChannelPublisher, prepareExistingChannelSticker, repostChannelSticker, resolveChannel } = require('../../src/whatsapp/channel');
const { buildWebp } = require('../helpers/webp-builder');

const invite = 'abcdefghijABCDEFGHIJ';
const config = loadConfig({ CHANNEL_INVITE: invite, CHANNEL_PUBLISHER_NUMBER: '62123456789' });
const publisher = config.channelPublisherJid;

test('only the explicit channel command marks a sticker for publication', () => {
    const message = caption => ({ message: { videoMessage: { caption } } });
    assert.equal(parseCommand(message('!a'), config).channel, undefined);
    assert.equal(parseCommand(message('!saluran 0:05-0:07'), config).channel, true);
    assert.equal(parseCommand(message('!saluran'), loadConfig({})), null);
});

test('start and stop only apply to standalone text, and old jobs stay cancelled after starting again', () => {
    const text = conversation => ({ message: { conversation } });
    assert.deepEqual(parseCommand(text('!saluran'), config), { kind: 'channel-mode', channel: true, enabled: true });
    assert.deepEqual(parseCommand(text('!stopsaluran'), config), { kind: 'channel-mode', channel: true, enabled: false });
    assert.equal(parseCommand(text('!stopsaluran later'), config), null);
    const mode = createChannelMode();
    assert.equal(mode.capture(), null);
    mode.setEnabled(true);
    const old = mode.capture();
    mode.setEnabled(true);
    assert.equal(old(), true);
    mode.setEnabled(false);
    assert.equal(old(), false);
    mode.setEnabled(true);
    assert.equal(old(), false);
    assert.equal(mode.capture()(), true);
});

test('the configured private sender can publish with a verified phone or LID', async () => {
    const sock = { signalRepository: { lidMapping: { getPNForLID: async () => publisher } } };
    assert.equal(await isChannelPublisher(sock, { fromMe: false, remoteJid: publisher }, publisher), true);
    assert.equal(await isChannelPublisher(sock, { fromMe: false, remoteJid: '55@lid' }, publisher), true);
    assert.equal(await isChannelPublisher({}, { fromMe: false, remoteJid: '55@lid', remoteJidAlt: publisher }, publisher), true);
    assert.equal(await isChannelPublisher({}, { fromMe: false, remoteJid: '1001@s.whatsapp.net', remoteJidAlt: publisher }, publisher), false);
    assert.equal(await isChannelPublisher(sock, { fromMe: false, remoteJid: '55@g.us', participant: publisher }, publisher), false);
    assert.equal(await isChannelPublisher(sock, { fromMe: true, remoteJid: publisher }, publisher), false);
});

async function mediaFixture(type, body) {
    const fileSha256 = createHash('sha256').update(body).digest();
    const mediaKey = Buffer.alloc(32, type === 'sticker' ? 1 : 2);
    const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, type);
    const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
    const encrypted = Buffer.concat([cipher.update(body), cipher.final()]);
    const mac = createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10);
    return {
        directPath: `/${type}`, fileSha256, mediaKey, body,
        encrypted: Buffer.concat([encrypted, mac])
    };
}

async function stickerFixture(stickerFixtureData, soundFixtureData, format) {
    installStickerAudioPatch(proto);
    const sticker = proto.Message.StickerMessage.create(stickerFixtureData);
    if (soundFixtureData) {
        const audio = proto.Message.AudioMessage.encode({ ...soundFixtureData, seconds: 3, ptt: true }).finish();
        attachAudioToSticker(sticker, audio, format);
    }
    if (format) {
        const inner = proto.Message.encode({ stickerMessage: sticker }).finish();
        const wire = wrapSoundSticker(proto, inner);
        return proto.Message.decode(wire).stickerMessage;
    }
    const message = proto.Message.encode({ ephemeralMessage: { message: { stickerMessage: sticker } } }).finish();
    return proto.Message.decode(message).ephemeralMessage.message.stickerMessage;
}

test('reposting reuses the original image and audio bytes, and plain stickers stay silent', async () => {
    const still = await mediaFixture('sticker', buildWebp({ width: 280, height: 330, animated: false }));
    const sound = await mediaFixture('audio', Buffer.from('OggSExample'));
    let encryptedUpload;
    const sock = {
        refreshMediaConn: async () => ({ hosts: [{ hostname: 'mmg.whatsapp.net' }], auth: 'test' }),
        waUploadToServer: async (path, options) => {
            assert.equal(options.mediaType, 'audio');
            encryptedUpload = await readFile(path);
            return { directPath: '/encrypted-audio', mediaUrl: 'https://mmg.whatsapp.net/encrypted-audio' };
        }
    };
    const posted = [];
    const request = async (url, options) => {
        const path = new URL(url).pathname;
        assert.equal(options.redirect, 'error');
        if (!options.body) return new Response(path === '/sticker' ? still.encrypted : sound.encrypted);
        posted.push([path.split('/')[2], options.body]);
        return Response.json({ direct_path: '/new-cdn-path', handle: 'handle' });
    };
    const withAudio = await prepareExistingChannelSticker(sock, await stickerFixture(still, sound), request);
    assert.deepEqual(posted, [['newsletter-sticker', still.body]]);
    const sticker = proto.Message.decode(withAudio.bytes).stickerMessage;
    assert.equal(sticker.width, 280);
    assert.equal(sticker.height, 330);
    assert.equal(sticker.isAnimated, false);
    const inner = findBytesField(parseRawFields(withAudio.bytes), 26).payload;
    const embedded = proto.Message.AudioMessage.decode(findBytesField(parseRawFields(inner), 26).payload);
    assert.equal(embedded.seconds, 3);
    assert.equal(embedded.url, 'https://mmg.whatsapp.net/encrypted-audio');
    assert.equal(embedded.directPath, '/encrypted-audio');
    assert.deepEqual(Buffer.from(embedded.fileEncSha256), createHash('sha256').update(encryptedUpload).digest());
    const { cipherKey, iv } = await getMediaKeys(embedded.mediaKey, 'audio');
    const decoder = createDecipheriv('aes-256-cbc', cipherKey, iv);
    assert.deepEqual(Buffer.concat([decoder.update(encryptedUpload.subarray(0, -10)), decoder.final()]), sound.body);

    posted.length = 0;
    const format = { mode: 0, label: Buffer.from('🔊') };
    const modern = await stickerFixture(still, sound, format);
    assert.ok(modern, 'decodes the newer WhatsApp wrapper into an incoming sticker');
    const modernRepost = await prepareExistingChannelSticker(sock, modern, request);
    const wrapped = findBytesField(parseRawFields(Buffer.from(modernRepost.bytes)), 134);
    const nestedMessage = findBytesField(parseRawFields(wrapped.payload), 1);
    const nestedSticker = findBytesField(parseRawFields(nestedMessage.payload), 26);
    const stickerFields = parseRawFields(nestedSticker.payload);
    assert.equal(findVarint(stickerFields, 24), 0);
    assert.equal(findBytesField(stickerFields, 25).payload.toString('utf8'), '🔊');
    assert.equal(proto.Message.AudioMessage.decode(findBytesField(stickerFields, 26).payload).seconds, 3);

    posted.length = 0;
    encryptedUpload = undefined;
    const silent = await prepareExistingChannelSticker(sock, await stickerFixture(still), request);
    assert.deepEqual(posted, [['newsletter-sticker', still.body]]);
    assert.equal(encryptedUpload, undefined);
    assert.equal(findBytesField(parseRawFields(findBytesField(parseRawFields(silent.bytes), 26).payload), 26), undefined);
});

test('stopping while media is prepared prevents a queued sticker from reaching the channel', async () => {
    const media = await mediaFixture('sticker', buildWebp({ width: 512, height: 512 }));
    const sticker = await stickerFixture(media);
    let enabled = true;
    let sends = 0;
    const sock = {
        refreshMediaConn: async () => ({ hosts: [{ hostname: 'mmg.whatsapp.net' }], auth: 'test' }),
        query: async stanza => {
            sends++;
            return { tag: 'ack', attrs: { class: 'message', id: stanza.attrs.id } };
        }
    };
    const request = async (_, options) => {
        if (!options.body) return new Response(media.encrypted);
        enabled = false;
        return Response.json({ direct_path: '/new-cdn-path', handle: 'handle' });
    };
    assert.equal(await repostChannelSticker(sock, '55@newsletter', 'id', sticker, { isCurrent: () => enabled, request }), false);
    assert.equal(sends, 0);
});

test('a stale WhatsApp media hostname falls back to the default CDN using the same direct path', async () => {
    const media = await mediaFixture('sticker', buildWebp({ width: 512, height: 512 }));
    const sticker = await stickerFixture({ ...media, url: 'https://unreachable.whatsapp.net/sticker' });
    const hosts = [];
    const sock = { refreshMediaConn: async () => ({ hosts: [{ hostname: 'mmg.whatsapp.net' }], auth: 'test' }) };
    const request = async (url, options) => {
        if (options.method === 'POST') return Response.json({ direct_path: '/reposted', handle: 'handle' });
        const { hostname, pathname } = new URL(url);
        assert.equal(pathname, '/sticker');
        hosts.push(hostname);
        if (hostname === 'unreachable.whatsapp.net') throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
        return new Response(media.encrypted);
    };
    assert.equal((await prepareExistingChannelSticker(sock, sticker, request)).mediaHandle, 'handle');
    assert.deepEqual(hosts, ['unreachable.whatsapp.net', 'mmg.whatsapp.net']);
});

test('publication targets the configured invite only when the bot is a channel admin', async () => {
    const metadata = role => async (type, key) => {
        if (type === 'invite') {
            assert.equal(key, invite);
            return { id: '55@newsletter' };
        }
        assert.equal(type, 'jid');
        assert.equal(key, '55@newsletter');
        return {
            id: '55@newsletter',
            thread_metadata: { name: { text: 'Test Channel' } },
            viewer_metadata: { role }
        };
    };
    assert.deepEqual(await resolveChannel({ newsletterMetadata: metadata('ADMIN') }, invite),
        { jid: '55@newsletter', name: 'Test Channel' });
    await assert.rejects(resolveChannel({ newsletterMetadata: metadata('SUBSCRIBER') }, invite), /akses admin/);
});
