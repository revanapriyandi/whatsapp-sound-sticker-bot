'use strict';

const { createDecipheriv, createHash, createHmac, timingSafeEqual } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { getMediaKeys, getUrlFromDirectPath, jidNormalizedUser, prepareWAMessageMedia, proto } = require('@whiskeysockets/baileys');
const { computeWaveform } = require('../media/audio');
const { STICKER_SIZE } = require('../media/sticker');
const { parseWebp } = require('../media/webp');
const { attachAudioToSticker, getReceivedStickerAudio, getReceivedSoundFormat, wrapSoundSticker } = require('../sticker-audio-patch');
const { embeddedAudioSize } = require('./send');

const CHANNEL_JID = /^\d+@newsletter$/;
const USER_JID = /^\d+(?::\d+)?@(?:lid|s\.whatsapp\.net)$/;
const MEDIA_HOST = /^(?:[a-z0-9-]+\.)+(?:whatsapp\.net|fbcdn\.net|facebook\.com)$/i;
const STICKER_LIMIT = 2 * 1024 * 1024;
const AUDIO_LIMIT = 4 * 1024 * 1024;
const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus';

async function resolveChannel(sock, invite) {
    const publicMetadata = await sock.newsletterMetadata('invite', invite);
    const jid = publicMetadata?.id;
    if (!CHANNEL_JID.test(jid ?? '')) throw new Error('Tautan saluran tidak mengembalikan ID yang valid.');

    const metadata = await sock.newsletterMetadata('jid', jid);
    const role = metadata?.viewer_metadata?.role;
    if (metadata?.id !== jid || !['ADMIN', 'OWNER'].includes(role)) {
        const knownRole = ['GUEST', 'SUBSCRIBER'].includes(role) ? role : 'unavailable';
        throw new Error(`Akun bot tidak punya akses admin ke saluran yang dikonfigurasi (${knownRole}).`);
    }
    return { jid, name: metadata.thread_metadata?.name?.text ?? publicMetadata.thread_metadata?.name?.text ?? '' };
}

async function isChannelPublisher(sock, key, publisherJid) {
    if (!publisherJid || key?.fromMe !== false || !USER_JID.test(key.remoteJid ?? '')) return false;
    const sender = jidNormalizedUser(key.remoteJid);
    if (!sender.endsWith('@lid')) return sender === publisherJid;
    if (USER_JID.test(key.remoteJidAlt ?? '') && jidNormalizedUser(key.remoteJidAlt) === publisherJid) return true;
    const phones = sock.signalRepository?.lidMapping;
    const phone = await phones?.getPNForLID?.(sender);
    return Boolean(phone) && jidNormalizedUser(phone) === publisherJid;
}

async function uploadChannelMedia(connection, body, type, request) {
    const fileSha256 = createHash('sha256').update(body).digest();
    const token = fileSha256.toString('base64url');
    let lastStatus;
    for (const { hostname } of connection.hosts) {
        if (!MEDIA_HOST.test(hostname)) continue;
        const endpoint = new URL(`https://${hostname}/newsletter/newsletter-${type}/${token}`);
        endpoint.searchParams.set('auth', connection.auth);
        endpoint.searchParams.set('token', token);
        try {
            const response = await request(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/octet-stream', Origin: 'https://web.whatsapp.com' },
                body,
                redirect: 'error',
                signal: AbortSignal.timeout(10000)
            });
            lastStatus = response.status;
            if (!response.ok) {
                await response.body?.cancel();
                continue;
            }
            const media = await response.json();
            const directPath = media.direct_path;
            if (typeof directPath !== 'string' || !directPath.startsWith('/') || directPath.startsWith('//')) continue;
            return {
                handle: media.handle,
                fields: { directPath, fileSha256, fileLength: body.length }
            };
        } catch {
            // Try the next media host without exposing the authenticated URL.
        }
    }
    throw new Error(`Unggahan ${type} saluran gagal${lastStatus ? ` (HTTP ${lastStatus})` : ''}.`);
}

async function prepareStickerBytes(sock, { webp, width, height, isAnimated, sound }, request) {
    const connection = await sock.refreshMediaConn();
    const [stickerUpload, audioUpload] = await Promise.all([
        uploadChannelMedia(connection, webp, 'sticker', request),
        sound && prepareWAMessageMedia({
            audio: sound.ogg,
            seconds: sound.seconds,
            mimetype: AUDIO_MIMETYPE
        }, { upload: sock.waUploadToServer, mediaUploadTimeoutMs: 10000 })
    ]);
    if (typeof stickerUpload.handle !== 'string' || !stickerUpload.handle) {
        throw new Error('WhatsApp tidak mengembalikan media handle untuk stiker saluran.');
    }

    const sticker = proto.Message.StickerMessage.create({
        ...stickerUpload.fields,
        mimetype: 'image/webp',
        width,
        height,
        isAnimated,
        stickerSentTs: Date.now()
    });
    // A sticker's embedded audio is fetched by the client as ordinary encrypted
    // audio, even though the top-level sticker artwork is channel media.
    const audioMedia = audioUpload?.audioMessage;
    if (sound && (!audioMedia?.url || !audioMedia.directPath ||
        audioMedia.mediaKey?.length !== 32 || audioMedia.fileEncSha256?.length !== 32)) {
        throw new Error('WhatsApp tidak mengembalikan referensi audio stiker yang lengkap.');
    }
    const audio = audioMedia ? proto.Message.AudioMessage.encode({
        ...audioMedia,
        mimetype: AUDIO_MIMETYPE,
        seconds: sound.seconds,
        ptt: sound.ptt,
        waveform: sound.waveform
    }).finish() : null;
    attachAudioToSticker(sticker, audio, sound?.format);
    const bytes = Buffer.from(proto.Message.encode({ stickerMessage: sticker }).finish());
    if (embeddedAudioSize(bytes) !== (audio?.length ?? null)) {
        throw new Error('Audio stiker saluran tidak sesuai dengan sumbernya.');
    }
    return { bytes: sound?.format ? wrapSoundSticker(proto, bytes) : bytes, mediaHandle: stickerUpload.handle };
}

async function prepareChannelSticker(sock, { webpPath, oggPath, seconds }, request = fetch) {
    const [webp, ogg, waveform] = await Promise.all([
        readFile(webpPath),
        readFile(oggPath),
        computeWaveform(oggPath)
    ]);
    return prepareStickerBytes(sock, {
        webp, width: STICKER_SIZE, height: STICKER_SIZE, isAnimated: true, sound: { ogg, seconds, waveform, ptt: true }
    }, request);
}

async function downloadExistingMedia(media, type, limit, request) {
    if (media.mediaKey?.length !== 32 || media.fileSha256?.length !== 32 ||
        Number(media.fileLength) > limit) {
        throw new Error('Referensi media stiker tidak lengkap atau ukurannya melebihi batas.');
    }
    const directPath = typeof media.directPath === 'string' && /^\/(?![/\\])/.test(media.directPath)
        ? media.directPath : undefined;
    let sourceUrl;
    if (media.url) {
        const url = URL.parse(media.url);
        if (url?.protocol === 'https:' && MEDIA_HOST.test(url.host) && !url.username && !url.password) sourceUrl = url;
    }
    if (!directPath && !sourceUrl) throw new Error('Stiker tidak memiliki tautan media WhatsApp yang valid.');
    const urls = directPath
        ? new Set([getUrlFromDirectPath(directPath, sourceUrl?.host), getUrlFromDirectPath(directPath)])
        : [sourceUrl.href];
    let response;
    let lastStatus;
    for (const url of urls) {
        try {
            const candidate = await request(url, {
                headers: { Origin: 'https://web.whatsapp.com' },
                redirect: 'error',
                signal: AbortSignal.timeout(12000)
            });
            if (candidate.ok && candidate.body) {
                response = candidate;
                break;
            }
            lastStatus = candidate.status;
            await candidate.body?.cancel();
        } catch {
            // The device's media hostname may be unavailable from the server.
        }
    }
    if (!response) throw new Error(`Media WhatsApp gagal diunduh${lastStatus ? ` (HTTP ${lastStatus})` : ''}.`);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit + 26) throw new Error('Media stiker melebihi batas ukuran.');
        chunks.push(chunk);
    }
    const encrypted = Buffer.concat(chunks, size);
    if (encrypted.length < 26) throw new Error('Media stiker tidak lengkap.');
    const { cipherKey, iv, macKey } = await getMediaKeys(media.mediaKey, type);
    const ciphertext = encrypted.subarray(0, -10);
    const mac = createHmac('sha256', macKey).update(iv).update(ciphertext).digest().subarray(0, 10);
    if (!timingSafeEqual(mac, encrypted.subarray(-10))) throw new Error('Autentikasi media stiker gagal.');
    const decoder = createDecipheriv('aes-256-cbc', cipherKey, iv);
    const bytes = Buffer.concat([decoder.update(ciphertext), decoder.final()]);
    if (bytes.length > limit) throw new Error('Media stiker melebihi batas ukuran.');
    if (!createHash('sha256').update(bytes).digest().equals(Buffer.from(media.fileSha256))) {
        throw new Error('Isi media stiker tidak cocok dengan data aslinya.');
    }
    return bytes;
}

async function prepareExistingChannelSticker(sock, sticker, request = fetch) {
    const rawAudio = getReceivedStickerAudio(sticker);
    const audio = rawAudio && proto.Message.AudioMessage.decode(rawAudio);
    const [webp, ogg] = await Promise.all([
        downloadExistingMedia(sticker, 'sticker', STICKER_LIMIT, request),
        audio && downloadExistingMedia(audio, 'audio', AUDIO_LIMIT, request)
    ]);
    const info = parseWebp(webp);
    if (!info) throw new Error('Media stiker bukan berkas WebP.');
    if (ogg && ogg.toString('ascii', 0, 4) !== 'OggS') throw new Error('Audio stiker bukan berkas Ogg.');
    return prepareStickerBytes(sock, {
        webp,
        width: info.width ?? (sticker.width || STICKER_SIZE),
        height: info.height ?? (sticker.height || STICKER_SIZE),
        isAnimated: info.animated || info.frames > 1,
        sound: ogg ? {
            ogg,
            seconds: audio.seconds || Math.max(1, Math.round(info.duration)),
            waveform: audio.waveform,
            ptt: Object.hasOwn(audio, 'ptt') ? audio.ptt : undefined,
            format: getReceivedSoundFormat(sticker)
        } : null
    }, request);
}

async function relayChannelSticker(sock, channelJid, requestId, { bytes, mediaHandle }) {
    const id = `3EB0${createHash('sha256').update(`${channelJid}:${requestId}`).digest('hex').slice(0, 18).toUpperCase()}`;
    const ack = await sock.query({
        tag: 'message',
        attrs: { to: channelJid, id, type: 'media', media_id: mediaHandle },
        content: [{ tag: 'plaintext', attrs: { mediatype: 'sticker' }, content: bytes }]
    }, 15000);
    if (ack?.tag !== 'ack' || ack.attrs?.class !== 'message' || ack.attrs?.id !== id || ack.attrs?.error) {
        throw new Error('WhatsApp belum mengonfirmasi posting ini.');
    }
    return ack.attrs.server_id;
}

async function publishChannelSticker(sock, channelJid, requestId, parts, signal) {
    signal?.throwIfAborted();
    const sticker = await prepareChannelSticker(sock, parts);
    signal?.throwIfAborted();
    return relayChannelSticker(sock, channelJid, requestId, sticker);
}

async function repostChannelSticker(sock, channelJid, requestId, sticker, { isCurrent, onPublish, request = fetch }) {
    if (!isCurrent()) return false;
    const prepared = await prepareExistingChannelSticker(sock, sticker, request);
    if (!isCurrent()) return false;
    onPublish?.();
    await relayChannelSticker(sock, channelJid, requestId, prepared);
    return true;
}

module.exports = {
    isChannelPublisher, prepareChannelSticker, prepareExistingChannelSticker,
    publishChannelSticker, repostChannelSticker, resolveChannel
};
