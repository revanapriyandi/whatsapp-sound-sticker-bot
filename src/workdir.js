'use strict';

/**
 * Per-request working directories.
 *
 * By default every request works in a fresh folder under the OS temp directory
 * that is deleted when the request ends, so received videos do not stay on disk.
 * With `SAVE_OUTPUTS=1` the folder is created under `outputs/<timestamp>/` and
 * kept for inspection; only the newest `KEEP_OUTPUTS` folders are retained.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * @param {{ saveOutputs: boolean, outputsDir: string, keepOutputs: number }} config
 * @returns {{ dir: string, persistent: boolean, cleanup: () => void }}
 */
function createWorkDir({ saveOutputs, outputsDir, keepOutputs }) {
    if (!saveOutputs) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sound-sticker-'));
        return { dir, persistent: false, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
    }

    fs.mkdirSync(outputsDir, { recursive: true });
    const dir = path.join(outputsDir, new Date().toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    pruneOldFolders(outputsDir, keepOutputs);
    return { dir, persistent: true, cleanup: () => {} };
}

/**
 * Deletes the oldest subfolders of `parent` (by name, which is an ISO timestamp)
 * so that at most `keep` remain.
 *
 * @param {string} parent
 * @param {number} keep
 */
function pruneOldFolders(parent, keep) {
    const folders = fs.readdirSync(parent).sort();
    for (const old of folders.slice(0, Math.max(0, folders.length - keep))) {
        fs.rmSync(path.join(parent, old), { recursive: true, force: true });
    }
}

/**
 * Deletes temporary request folders left behind by a crash or a killed process.
 * Folders of requests that are still running are younger than `maxAgeMs`.
 *
 * @returns {number} How many folders were removed.
 */
function sweepStaleWorkDirs(maxAgeMs = 60 * 60 * 1000, parent = os.tmpdir(), now = Date.now()) {
    let removed = 0;
    for (const name of fs.readdirSync(parent)) {
        if (!name.startsWith('sound-sticker-')) continue;
        const dir = path.join(parent, name);
        try {
            if (now - fs.statSync(dir).mtimeMs < maxAgeMs) continue;
            fs.rmSync(dir, { recursive: true, force: true });
            removed++;
        } catch { /* already gone */ }
    }
    return removed;
}

module.exports = { createWorkDir, pruneOldFolders, sweepStaleWorkDirs };
