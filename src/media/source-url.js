'use strict';

/**
 * Video links: validation, time ranges and fetching only the requested clip
 * with yt-dlp. The file lives in the request's work folder and is deleted with it.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { binaries } = require('./ffmpeg');

const execFileAsync = promisify(execFile);

/** Only these platforms (and their subdomains / short links) are fetched. */
const ALLOWED_HOSTS = ['tiktok.com', 'youtube.com', 'youtu.be', 'x.com', 'twitter.com',
    'facebook.com', 'fb.watch', 'reddit.com', 'redd.it'];

/**
 * Formats tagged "watermarked" (TikTok's download_addr) are skipped while a
 * clean one exists. `res:720` prefers the smallest side closest to 720 px, which
 * is plenty for a 512 px sticker and also right for vertical videos.
 */
const FORMAT = 'bv*[format_note!*=?watermark]+ba/b[format_note!*=?watermark]/bv*+ba/b';
const FORMAT_SORT = 'res:720';

const DOWNLOAD_TIMEOUT_MS = 180_000;

/**
 * @param {string} text
 * @returns {string | null} Normalised URL when it points to an allowed platform.
 */
function parseVideoUrl(text) {
    let url;
    try {
        url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase();
    return ALLOWED_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`)) ? url.href : null;
}

/**
 * Parses `90`, `1:30` or `1:02:03` into seconds.
 *
 * @param {string} text
 * @returns {number | null}
 */
function parseTimestamp(text) {
    if (!/^\d{1,5}(?::\d{1,2}){0,2}$/.test(text)) return null;
    const parts = text.split(':').map(Number);
    if (parts.slice(1).some((part) => part > 59)) return null;
    return parts.reduce((total, part) => total * 60 + part, 0);
}

/**
 * Parses `start` or `start-end` (e.g. `1:20-1:30`).
 *
 * @param {string} text
 * @param {number} maxSeconds Longest clip allowed.
 * @returns {{ start: number, length: number } | { error: string } | null} `null` when it is not a time.
 */
function parseTimeRange(text, maxSeconds) {
    const match = /^([\d:]+)(?:-([\d:]+))?$/.exec(text);
    if (!match) return null;
    const start = parseTimestamp(match[1]);
    const end = match[2] === undefined ? undefined : parseTimestamp(match[2]);
    if (start === null || end === null) return { error: `Format waktu "${text}" tidak dikenali.` };
    if (end !== undefined && end <= start) return { error: 'Waktu akhir harus lebih besar dari waktu mulai.' };
    return { start, length: Math.min(end === undefined ? maxSeconds : end - start, maxSeconds) };
}

/** @param {number} seconds */
function formatTimestamp(seconds) {
    const minutes = Math.floor(seconds / 60);
    return `${minutes}:${String(Math.round((seconds - minutes * 60) * 1000) / 1000).padStart(2, '0')}`;
}

/**
 * Downloads only `range` of the video at `url` into `dir`.
 *
 * @param {string} url Already validated with {@link parseVideoUrl}.
 * @param {string} dir
 * @param {{ start: number, length: number }} range
 * @param {{ ytDlp?: string, run?: typeof execFileAsync }} [options]
 * @returns {Promise<string>} Path of the downloaded clip.
 */
async function downloadUrlClip(url, dir, range, { ytDlp = process.env.YTDLP_PATH || 'yt-dlp', run = execFileAsync } = {}) {
    const args = [
        '--no-playlist', '--no-cache-dir', '--no-mtime', '--no-progress', '--quiet', '--no-warnings',
        '--match-filter', '!is_live',
        '-f', FORMAT, '-S', FORMAT_SORT, '--merge-output-format', 'mp4',
        '--download-sections', `*${range.start}-${range.start + range.length}`, '--force-keyframes-at-cuts',
        '--js-runtimes', `node:${process.execPath}`,
        ...(path.isAbsolute(binaries.ffmpeg) ? ['--ffmpeg-location', binaries.ffmpeg] : []),
        // Netscape cookies file of a throwaway account; Reddit refuses anonymous downloads.
        ...(process.env.YTDLP_COOKIES ? ['--cookies', process.env.YTDLP_COOKIES] : []),
        '-o', path.join(dir, 'source.%(ext)s'),
        '--print', 'after_move:filepath',
        '--', url
    ];
    const { stdout } = await run(ytDlp, args, { timeout: DOWNLOAD_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
    const file = String(stdout).trim().split('\n').pop()?.trim();
    if (!file || path.dirname(path.resolve(file)) !== path.resolve(dir) || !fs.existsSync(file)) {
        throw new Error('yt-dlp did not produce a video file');
    }
    return file;
}

module.exports = { ALLOWED_HOSTS, FORMAT, parseVideoUrl, parseTimestamp, parseTimeRange, formatTimestamp, downloadUrlClip };
