'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseVideoUrl, parseTimeRange, downloadUrlClip } = require('../../src/media/source-url');
const { parseCommand } = require('../../src/bot');
const { sweepStaleWorkDirs } = require('../../src/workdir');

const config = { command: '!a', testCommand: '!t', debug: false, maxSeconds: 10 };
const text = (body) => ({ message: { conversation: body } });

test('only links of supported platforms are accepted', () => {
    for (const ok of ['https://vt.tiktok.com/ZS123/', 'https://www.youtube.com/watch?v=aB_c', 'youtu.be/aB_c',
        'https://x.com/u/status/1', 'https://twitter.com/u/status/1', 'https://www.facebook.com/reel/1',
        'https://fb.watch/abc/', 'https://www.reddit.com/r/a/comments/b/c/', 'https://v.redd.it/xyz']) {
        assert.ok(parseVideoUrl(ok), ok);
    }
    for (const bad of ['https://evil.com/tiktok.com', 'https://tiktok.com.evil.com/', 'file:///etc/passwd',
        'https://user:pw@youtube.com/', 'https://youtube.com:8080/', 'http://169.254.169.254/', 'nonsense']) {
        assert.equal(parseVideoUrl(bad), null, bad);
    }
});

test('time ranges accept seconds, m:ss and h:mm:ss, capped at the maximum', () => {
    assert.deepEqual(parseTimeRange('1:20-1:30', 10), { start: 80, length: 10 });
    assert.deepEqual(parseTimeRange('1:20-1:25', 10), { start: 80, length: 5 });
    assert.deepEqual(parseTimeRange('1:20-2:00', 10), { start: 80, length: 10 });
    assert.deepEqual(parseTimeRange('1:02:03', 10), { start: 3723, length: 10 });
    assert.deepEqual(parseTimeRange('45', 10), { start: 45, length: 10 });
    assert.ok('error' in parseTimeRange('1:30-1:20', 10));
    assert.ok('error' in parseTimeRange('1:75', 10));
    assert.equal(parseTimeRange('abc', 10), null);
});

test('parseCommand reads link and crop from a text message, keeping the link case', () => {
    assert.deepEqual(parseCommand(text('!A https://youtu.be/AbC_1 0:05-0:12'), config),
        { kind: 'sticker', url: 'https://youtu.be/AbC_1', range: { start: 5, length: 7 } });
    assert.deepEqual(parseCommand(text('!a 1:00 https://vt.tiktok.com/ZS1/'), config),
        { kind: 'sticker', url: 'https://vt.tiktok.com/ZS1/', range: { start: 60, length: 10 } });
    assert.deepEqual(parseCommand(text('!a https://vt.tiktok.com/ZS1/'), config),
        { kind: 'sticker', url: 'https://vt.tiktok.com/ZS1/', range: null });
});

test('parseCommand reads a crop from a video caption', () => {
    const command = parseCommand({ message: { videoMessage: { caption: '!a 0:03-0:06', seconds: 20 } } }, config);
    assert.equal(command.kind, 'sticker');
    assert.deepEqual(command.range, { start: 3, length: 3 });
});

test('bad arguments return help with the reason', () => {
    assert.match(parseCommand(text('!a https://evil.com/x'), config).error, /tidak didukung/);
    assert.match(parseCommand(text('!a 0:10'), config).error, /link/);
    assert.match(parseCommand(text('!a https://youtu.be/x 2:00-1:00'), config).error, /lebih besar/);
    assert.match(parseCommand({ message: { videoMessage: { caption: '!a https://youtu.be/x' } } }, config).error, /bukan format waktu/);
    assert.equal(parseCommand(text('!ab https://youtu.be/x'), config), null);
});

test('downloadUrlClip asks yt-dlp for only the clip and returns its file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'url-test-'));
    try {
        let seen;
        const file = await downloadUrlClip('https://youtu.be/x', dir, { start: 80, length: 10 }, {
            run: async (bin, args) => {
                seen = args;
                const out = path.join(dir, 'source.mp4');
                fs.writeFileSync(out, 'x');
                return { stdout: `${out}\n` };
            }
        });
        assert.equal(file, path.join(dir, 'source.mp4'));
        assert.equal(seen[seen.indexOf('--download-sections') + 1], '*80-90');
        assert.deepEqual(seen.slice(-2), ['--', 'https://youtu.be/x']);
        await assert.rejects(downloadUrlClip('https://youtu.be/x', dir, { start: 0, length: 5 },
            { run: async () => ({ stdout: '/etc/passwd\n' }) }));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('sweepStaleWorkDirs removes only old request folders', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-test-'));
    try {
        for (const name of ['sound-sticker-old', 'sound-sticker-new', 'other']) fs.mkdirSync(path.join(parent, name));
        const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
        fs.utimesSync(path.join(parent, 'sound-sticker-old'), old, old);
        fs.utimesSync(path.join(parent, 'other'), old, old);
        assert.equal(sweepStaleWorkDirs(60 * 60 * 1000, parent), 1);
        assert.deepEqual(fs.readdirSync(parent).sort(), ['other', 'sound-sticker-new']);
    } finally {
        fs.rmSync(parent, { recursive: true, force: true });
    }
});
