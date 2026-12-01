'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCommand, isFresh, createSeenSet, enqueueStickerCommand } = require('../../src/bot');
const { clipDuration } = require('../../src/handlers');
const { createQueue } = require('../../src/queue');

const config = { command: '!a', testCommand: '!t', debug: false };
const videoWith = (caption) => ({ key: { id: '1' }, message: { videoMessage: { caption, seconds: 5 } } });

test('parseCommand recognises the sticker command case-insensitively', () => {
    const command = parseCommand(videoWith('  !A '), config);
    assert.equal(command.kind, 'sticker');
    assert.equal(command.video.seconds, 5);
});

test('parseCommand accepts videos sent as documents with a caption', () => {
    const message = { message: { documentWithCaptionMessage: { message: { videoMessage: { caption: '!a' } } } } };
    assert.equal(parseCommand(message, config).kind, 'sticker');
});

test('parseCommand ignores other messages', () => {
    assert.equal(parseCommand(videoWith('hello'), config), null);
    assert.equal(parseCommand(videoWith(undefined), config), null);
    assert.equal(parseCommand({ message: { conversation: 'halo' } }, config), null);
    assert.equal(parseCommand({ message: null }, config), null);
});

test('a standalone sticker command opens usage help', () => {
    assert.deepEqual(parseCommand({ message: { conversation: ' !A ' } }, config), { kind: 'help' });
    assert.deepEqual(parseCommand({ message: { extendedTextMessage: { text: '!a' } } }, config), { kind: 'help' });
});

test('the test command only works in debug mode', () => {
    assert.equal(parseCommand(videoWith('!t'), config), null);
    assert.equal(parseCommand(videoWith('!t'), { ...config, debug: true }).kind, 'test');
});

test('isFresh discards replayed history', () => {
    const now = 1_000_000_000;
    assert.equal(isFresh({ messageTimestamp: now / 1000 - 30 }, 120, now), true);
    assert.equal(isFresh({ messageTimestamp: now / 1000 - 300 }, 120, now), false);
    assert.equal(isFresh({}, 120, now), false);
});

test('createSeenSet detects duplicates and forgets the oldest ids', () => {
    const seen = createSeenSet(2);
    assert.equal(seen.add('a'), true);
    assert.equal(seen.add('a'), false);
    seen.add('b');
    seen.add('c');
    assert.equal(seen.add('a'), true, '"a" was evicted and counts as new again');
});

test('clipDuration uses the real length capped at the maximum', () => {
    assert.equal(clipDuration(8.4, 9, 25), 8.4);
    assert.equal(clipDuration(120, 120, 25), 25);
    assert.equal(clipDuration(null, 7, 25), 7);
    assert.equal(clipDuration(null, undefined, 25), 25);
});

const waitForReplies = () => new Promise(setImmediate);
const stickerRequest = { key: { id: 'video-1', remoteJid: 'test@g.us', participant: 'test@lid', fromMe: false } };
const stickerConfig = { ...config, maxParallelJobs: 1 };

test('a queued video gets ordered reactions on its original message', async () => {
    const queue = createQueue(1);
    const first = Promise.withResolvers();
    const occupied = queue.run(() => first.promise);
    const reactions = [];
    const sock = { async sendMessage(chat, { react }) {
        assert.equal(chat, stickerRequest.key.remoteJid);
        assert.deepEqual(react.key, stickerRequest.key);
        reactions.push(react.text);
    } };

    const job = enqueueStickerCommand({ sock, config: stickerConfig, queue }, stickerRequest, {}, async ({ react }) => {
        react('📤');
        return true;
    });
    await waitForReplies();
    assert.deepEqual(reactions, ['⏳']);

    first.resolve();
    await occupied;
    await job;
    await waitForReplies();
    assert.deepEqual(reactions, ['⏳', '⚙️', '📤', '✅']);
});

test('a conversion failure gives a failure reaction and a quoted explanation', async () => {
    const messages = [];
    const sock = { async sendMessage(chat, content, options) { messages.push({ content, options }); } };

    await enqueueStickerCommand({ sock, config: stickerConfig, queue: createQueue(1) }, stickerRequest, {}, async () => {
        throw Object.assign(new Error('invalid input'), { step: 'convert (ffmpeg)' });
    });
    await waitForReplies();

    assert.deepEqual(messages.flatMap(({ content }) => content.react ? [content.react.text] : []), ['⚙️', '❌']);
    const explanation = messages.find(({ content }) => content.text);
    assert.match(explanation.content.text, /mengonversi video/i);
    assert.equal(explanation.options.quoted, stickerRequest);
});

test('a failed reaction does not stop conversion or the final reaction', async () => {
    const reactions = [];
    const sock = { async sendMessage(chat, { react }) {
        reactions.push(react.text);
        if (react.text === '⚙️') throw new Error('reaction unavailable');
    } };

    await enqueueStickerCommand({ sock, config: stickerConfig, queue: createQueue(1) }, stickerRequest, {}, async () => true);
    await waitForReplies();

    assert.deepEqual(reactions, ['⚙️', '✅']);
});

test('a rejected video gets a failure reaction while its handler explains why', async () => {
    const reactions = [];
    const sock = { async sendMessage(chat, { react }) { reactions.push(react.text); } };

    await enqueueStickerCommand({ sock, config: stickerConfig, queue: createQueue(1) }, stickerRequest, {}, async () => false);
    await waitForReplies();

    assert.deepEqual(reactions, ['⚙️', '❌']);
});
