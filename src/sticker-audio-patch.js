'use strict';

/**
 * Sound stickers.
 *
 * A WhatsApp sticker with sound is a regular `StickerMessage` that carries a
 * complete `AudioMessage` in protobuf field 26. Baileys' generated schema has no
 * such field, so this module wraps `StickerMessage.encode` and appends the
 * pre-encoded audio bytes right after the known fields.
 *
 * The audio to attach is looked up by the sticker's `fileSha256`, so only the
 * sticker that was explicitly registered gets the extra field; every other
 * sticker the library encodes is left untouched.
 */

const { log } = require('./logger');
const { createTtlCache } = require('./ttl-cache');
const { findBytesField, findVarint, parseRawFields } = require('./protobuf');

/** Field number of the embedded audio inside `StickerMessage`. */
const STICKER_AUDIO_FIELD = 26;

/** Protobuf tag for field 26 with wire type 2 (length-delimited): (26 << 3) | 2 = 210. */
const STICKER_AUDIO_TAG = (STICKER_AUDIO_FIELD << 3) | 2;
const SOUND_STICKER_WRAPPER = 134;
const STICKER_FIELD = 26;
const WRAPPED_MESSAGE_FIELD = 1;
const SOUND_MODE_FIELD = 24;
const SOUND_LABEL_FIELD = 25;

const PATCHED = Symbol.for('sound-sticker-bot.encode-patched');

/** @type {Map<string, Uint8Array>} fileSha256 (base64) -> encoded AudioMessage */
const AUDIO_TTL_MS = 60 * 60_000;
const pendingAudio = createTtlCache({ maxEntries: 200, ttlMs: AUDIO_TTL_MS });
const audioByMessage = new WeakMap();
const receivedAudio = new WeakMap();
const receivedSoundFormat = new WeakMap();
const nativeSoundStickers = new WeakSet();
const outgoingSoundFormat = new WeakMap();

function attachAudioToSticker(sticker, audioMessageBytes, soundFormat) {
    audioByMessage.set(sticker, audioMessageBytes);
    if (soundFormat) outgoingSoundFormat.set(sticker, soundFormat);
}

function getReceivedStickerAudio(sticker) {
    return receivedAudio.get(sticker);
}

function getReceivedSoundFormat(sticker) {
    return nativeSoundStickers.has(sticker) ? receivedSoundFormat.get(sticker) : undefined;
}

function wrapSoundSticker(proto, messageBytes) {
    return proto.Message.encode({}).uint32((SOUND_STICKER_WRAPPER << 3) | 2)
        .fork().uint32((WRAPPED_MESSAGE_FIELD << 3) | 2).bytes(messageBytes).ldelim().finish();
}

function inspectDecodedFields(decode, visit) {
    return function (reader, length, ...rest) {
        const isBuffer = reader instanceof Uint8Array;
        const buffer = isBuffer ? reader : reader?.buf;
        const start = isBuffer ? 0 : reader?.pos;
        const decoded = decode.call(this, reader, length, ...rest);
        if (buffer instanceof Uint8Array) {
            try {
                const end = isBuffer ? (length ?? buffer.length) : reader.pos;
                visit(decoded, buffer, start, end);
            } catch {
                // Leave the SDK's decoded message available when extension data cannot be read.
            }
        }
        return decoded;
    };
}

function fieldsAt(buffer, start, end) {
    return parseRawFields(Buffer.from(buffer.buffer, buffer.byteOffset + start, end - start));
}

/** @param {Uint8Array} fileSha256 */
const keyOf = (fileSha256) => Buffer.from(fileSha256).toString('base64');

/**
 * Registers the audio that must travel inside the sticker identified by `fileSha256`.
 *
 * @param {Uint8Array} fileSha256 Hash of the uploaded sticker file.
 * @param {Uint8Array} audioMessageBytes Encoded `AudioMessage`.
 */
function attachAudio(fileSha256, audioMessageBytes) {
    pendingAudio.set(keyOf(fileSha256), audioMessageBytes);
}

/** @param {Uint8Array} fileSha256 */
function detachAudio(fileSha256) {
    pendingAudio.del(keyOf(fileSha256));
}

/**
 * Wraps `proto.Message.StickerMessage.encode`. Safe to call more than once.
 *
 * @param {any} proto The `proto` namespace exported by Baileys.
 */
function installStickerAudioPatch(proto) {
    const StickerMessage = proto.Message.StickerMessage;
    if (StickerMessage.encode[PATCHED]) return;

    const originalEncode = StickerMessage.encode;
    const patchedEncode = function (message, writer) {
        const result = originalEncode.call(this, message, writer);
        try {
            if (message && message.fileSha256) {
                const audio = audioByMessage.has(message)
                    ? audioByMessage.get(message)
                    : pendingAudio.get(keyOf(message.fileSha256));
                if (audio) {
                    const format = outgoingSoundFormat.get(message);
                    if (format) {
                        result.uint32(SOUND_MODE_FIELD << 3).uint32(format.mode ?? 0);
                        if (format.label) result.uint32((SOUND_LABEL_FIELD << 3) | 2).bytes(format.label);
                    }
                    result.uint32(STICKER_AUDIO_TAG).bytes(audio);
                }
            }
        } catch (error) {
            log('ERR', `could not embed the audio in the sticker: ${error.message}`);
        }
        return result;
    };
    patchedEncode[PATCHED] = true;
    StickerMessage.encode = patchedEncode;

    StickerMessage.decode = inspectDecodedFields(StickerMessage.decode, (sticker, buffer, start, end) => {
        const fields = fieldsAt(buffer, start, end);
        const audio = findBytesField(fields, STICKER_AUDIO_FIELD);
        if (audio) {
            receivedAudio.set(sticker, Buffer.from(audio.payload));
            const mode = findVarint(fields, SOUND_MODE_FIELD);
            const label = findBytesField(fields, SOUND_LABEL_FIELD)?.payload;
            if (mode !== null || label) {
                receivedSoundFormat.set(sticker, { mode, label: label && Buffer.from(label) });
            }
        }
    });
    proto.Message.decode = inspectDecodedFields(proto.Message.decode, (message, buffer, start, end) => {
        if (message.stickerMessage) return;
        const wrapper = findBytesField(fieldsAt(buffer, start, end), SOUND_STICKER_WRAPPER);
        if (!wrapper) return;
        const inner = findBytesField(parseRawFields(wrapper.payload), WRAPPED_MESSAGE_FIELD);
        if (!inner) return;
        const encoded = findBytesField(parseRawFields(inner.payload), STICKER_FIELD);
        if (!encoded) return;
        const sticker = StickerMessage.decode(encoded.payload);
        if (!sticker.fileSha256 || !receivedAudio.has(sticker)) return;
        if (!receivedSoundFormat.has(sticker)) receivedSoundFormat.set(sticker, { mode: null, label: undefined });
        nativeSoundStickers.add(sticker);
        message.stickerMessage = sticker;
    });
}

module.exports = {
    AUDIO_TTL_MS, STICKER_AUDIO_FIELD, STICKER_AUDIO_TAG, attachAudio, detachAudio,
    attachAudioToSticker, getReceivedStickerAudio, getReceivedSoundFormat, installStickerAudioPatch, wrapSoundSticker
};
