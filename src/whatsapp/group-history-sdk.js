'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ANCHOR = '    const getMediaType = (message) => {';
const HISTORY_BRANCH = "        if (message.messageHistoryBundle) return 'group_history';";

function relaySourcePath() {
    const directory = path.dirname(require.resolve('@whiskeysockets/baileys'));
    return path.join(directory, 'Socket', 'messages-send.js');
}

function patchGroupHistoryRelay(source) {
    if (source.includes(HISTORY_BRANCH)) return source;
    if (source.split(ANCHOR).length !== 2) throw new Error('Unexpected Baileys media classifier');
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    return source.replace(ANCHOR, `${ANCHOR}${newline}${HISTORY_BRANCH}`);
}

function hasGroupHistoryRelay() {
    try {
        return fs.readFileSync(relaySourcePath(), 'utf8').includes(HISTORY_BRANCH);
    } catch {
        return false;
    }
}

if (require.main === module) {
    const target = process.argv[2] || relaySourcePath();
    const source = fs.readFileSync(target, 'utf8');
    const patched = patchGroupHistoryRelay(source);
    if (patched !== source) fs.writeFileSync(target, patched);
}

module.exports = { hasGroupHistoryRelay, patchGroupHistoryRelay, relaySourcePath };
