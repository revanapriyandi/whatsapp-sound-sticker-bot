'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const { proto } = require('@whiskeysockets/baileys');
const { attachGroupHistoryPilot, sendPilotHistory } = require('../../src/whatsapp/group-history-pilot');
const { patchGroupHistoryRelay, relaySourcePath } = require('../../src/whatsapp/group-history-sdk');
const { parseRawFields } = require('../../src/protobuf');

const groupId = '1230001@g.us';
const owner = { id: '110000001@lid', phoneNumber: '6280001@s.whatsapp.net', admin: 'admin' };
const member = { id: '110000002@lid' };
const newcomer = { id: '110000003@lid', phoneNumber: '6280003@s.whatsapp.net' };
const stamp = Math.floor(Date.now() / 1000) - 10;
const seed = (sender = owner.id, text = '!riwayat-uji') => proto.WebMessageInfo.fromObject({
    key: { remoteJid: groupId, participant: sender, id: 'AAA123', fromMe: false },
    message: { conversation: text },
    messageTimestamp: stamp
});
const nextTurn = () => new Promise(setImmediate);

async function attach(t) {
    const ev = new EventEmitter();
    const group = { id: groupId, addressingMode: 'lid', participants: [owner, member, newcomer] };
    const sock = { ev, user: owner, groupFetchAllParticipating: async () => ({ [groupId]: group }), groupMetadata: async () => group };
    const attempts = [];
    await attachGroupHistoryPilot(sock, async (_sock, jid, to, record, timestamp) => {
        attempts.push({ jid, to, record, timestamp });
    });
    const message = (entry, type = 'notify') => ev.emit('messages.upsert', { messages: [entry], type });
    const add = (participant = newcomer, id = groupId) => ev.emit('group-participants.update', { id, action: 'add', participants: [participant] });
    t.after(() => ev.removeAllListeners());
    return { message, add, group, attempts };
}

test('the next eligible join shares one original sample and ignores duplicate join events', async (t) => {
    const { message, add, attempts } = await attach(t);
    const entry = seed(owner.phoneNumber);
    message(entry);
    await nextTurn();
    add(newcomer, '999@g.us');
    add({ id: newcomer.phoneNumber });
    add(newcomer);
    await nextTurn();
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].jid, groupId);
    assert.equal(attempts[0].to, newcomer.id);
    assert.equal(attempts[0].timestamp, stamp);
    assert.deepEqual(Buffer.from(attempts[0].record), Buffer.from(proto.WebMessageInfo.encode(entry).finish()));
});

test('regular messages, member commands and replayed samples cannot arm the pilot', async (t) => {
    const { message, add, attempts } = await attach(t);
    message(seed(member.id));
    message(seed(owner.id, 'obrolan biasa'));
    message(seed(), 'append');
    await nextTurn();
    add();
    await nextTurn();
    assert.deepEqual(attempts, []);
});

test('temporary messages and recipients outside the group cannot cause a send', async (t) => {
    const { message, add, group, attempts } = await attach(t);
    message(seed());
    await nextTurn();
    add({ id: '110000004@lid' });
    await nextTurn();
    await nextTurn();
    group.ephemeralDuration = 86400;
    message(seed());
    await nextTurn();
    add();
    await nextTurn();
    assert.deepEqual(attempts, []);
});

test('a native notice follows an accepted history bundle with the original sample', async () => {
    const sent = [];
    const sock = { user: owner, waitForMessage: async () => ({ tag: 'ack', attrs: { class: 'message' } }),
        relayMessage: async (to, body, options) => sent.push({ to, body, options }) };
    const record = proto.WebMessageInfo.encode(seed()).finish();
    await sendPilotHistory(sock, groupId, newcomer.id, record, stamp, async (bytes, metadata) => {
        const fields = parseRawFields(bytes);
        assert.equal(fields.length, 1);
        assert.equal(fields[0].field, 1);
        assert.deepEqual(fields[0].payload, Buffer.from(record));
        assert.deepEqual(metadata.historyReceivers, [newcomer.id]);
        return proto.Message.fromObject({ messageHistoryBundle: { messageHistoryMetadata: metadata } });
    });
    assert.equal(sent.length, 2);
    assert.ok(sent[0].body.messageHistoryBundle);
    assert.ok(sent[1].body.messageHistoryNotice);
    assert.equal(sent[1].options.additionalNodes[0].attrs.appdata, 'group_history');
});

test('sends no notice if WhatsApp does not acknowledge the bundle', async () => {
    const sent = [];
    const sock = { user: owner, waitForMessage: async () => undefined,
        relayMessage: async (...args) => sent.push(args) };
    await assert.rejects(sendPilotHistory(sock, groupId, newcomer.id, Buffer.from('fixture'), stamp,
        async () => proto.Message.fromObject({ messageHistoryBundle: {} })), /acknowledg/i);
    assert.equal(sent.length, 1);
});

test('the relay selects group_history without changing sticker or document routing', () => {
    const source = readFileSync(relaySourcePath(), 'utf8');
    const patched = patchGroupHistoryRelay(source);
    assert.equal(patchGroupHistoryRelay(patched), patched);
    const start = patched.indexOf('    const getMediaType = ');
    const end = patched.indexOf('    const issuePrivacyTokens = ', start);
    assert.ok(end > start && start >= 0);
    const mediaType = runInNewContext(`${patched.slice(start, end)}\ngetMediaType`);
    assert.equal(mediaType({ messageHistoryBundle: {} }), 'group_history');
    assert.equal(mediaType({ stickerMessage: {} }), 'sticker');
    assert.equal(mediaType({ documentMessage: {} }), 'document');
    assert.equal(mediaType({ text: 'fixture' }), '');
});
