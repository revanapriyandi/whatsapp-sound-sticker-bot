'use strict';

const { generateMessageIDV2, jidNormalizedUser, proto } = require('@whiskeysockets/baileys');
const { log } = require('../logger');
const { prepareGroupHistoryMedia } = require('./group-history-media');

const COMMAND = '!riwayat-uji';
const SAMPLE_LIFETIME_SECONDS = 60 * 60;
const nowSeconds = () => Math.floor(Date.now() / 1000);

function participantIds(participant) {
    return [participant?.id, participant?.lid, participant?.phoneNumber].filter(Boolean).map(jidNormalizedUser);
}

function isAdmin(group, ids) {
    return group.participants.some(participant =>
        (participant.admin === 'admin' || participant.admin === 'superadmin') &&
        participantIds(participant).some(id => ids.includes(id)));
}

async function relayWithAck(sock, groupId, content, additionalNodes) {
    const messageId = generateMessageIDV2(sock.user.id);
    const [ack] = await Promise.all([
        sock.waitForMessage(messageId, 12000),
        sock.relayMessage(groupId, content, { messageId, additionalNodes, useCachedGroupMetadata: false })
    ]);
    if (ack?.tag !== 'ack' || ack.attrs?.class !== 'message' || ack.attrs?.error) {
        throw new Error('WhatsApp did not acknowledge the message');
    }
}

async function sendPilotHistory(sock, groupId, receiver, record, timestamp, prepare = prepareGroupHistoryMedia) {
    // GroupHistory.messages is a repeated, length-delimited WebMessageInfo field.
    const archive = Buffer.from(proto.Message.encode({}).uint32(10).bytes(record).finish());
    const metadata = { historyReceivers: [receiver], oldestMessageTimestamp: timestamp, messageCount: 1 };
    const bundle = await prepare(archive, metadata, (file, options) =>
        sock.waUploadToServer(file, { ...options, timeoutMs: 5000 }));
    await relayWithAck(sock, groupId, bundle);
    log('HISTORY-PILOT', 'bundle acknowledged by WhatsApp');
    const notice = proto.Message.fromObject({ messageHistoryNotice: { messageHistoryMetadata: metadata } });
    await relayWithAck(sock, groupId, notice, [{ tag: 'meta', attrs: { appdata: 'group_history' } }]);
    log('HISTORY-PILOT', 'notice acknowledged by WhatsApp');
}

async function attachGroupHistoryPilot(sock, send = sendPilotHistory) {
    const groups = Object.values(await sock.groupFetchAllParticipating());
    const ownIds = participantIds(sock.user);
    if (groups.length !== 1 || !groups[0].id.endsWith('@g.us') || !isAdmin(groups[0], ownIds)) {
        log('HISTORY-PILOT', 'requires exactly one group with the bot as an admin');
        return;
    }
    const groupId = groups[0].id;
    let sample;
    let busy = false;
    let lastSampleId;

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify' || busy) return;
        for (const entry of messages) {
            const key = entry.key;
            const body = entry.message;
            const text = body?.conversation ?? body?.extendedTextMessage?.text;
            const timestamp = Number(entry.messageTimestamp);
            const age = nowSeconds() - timestamp;
            if (key?.remoteJid !== groupId || !/^[a-f\d]+$/i.test(key.id || '') || text !== COMMAND ||
                body?.extendedTextMessage?.contextInfo?.expiration || !Number.isFinite(age) || age < 0 || age > 120) continue;

            const ids = key.fromMe ? ownIds : [key.participant, key.participantAlt].filter(Boolean).map(jidNormalizedUser);
            try {
                const group = await sock.groupMetadata(groupId);
                if (busy || group.ephemeralDuration || !isAdmin(group, ownIds) || !isAdmin(group, ids)) continue;
                if (key.id === lastSampleId || (sample && timestamp <= sample.timestamp)) continue;
                sample = { record: proto.WebMessageInfo.encode(entry).finish(), timestamp };
                lastSampleId = key.id;
                log('HISTORY-PILOT', 'sample armed for the next join');
            } catch {
                log('HISTORY-PILOT', 'could not verify the sample sender');
            }
        }
    });

    sock.ev.on('group-participants.update', async ({ id, action, participants }) => {
        if (id !== groupId || action !== 'add') return;
        log('HISTORY-PILOT', 'join event received');
        const age = sample && nowSeconds() - sample.timestamp;
        if (!sample || busy || age < 1 || age > SAMPLE_LIFETIME_SECONDS) return;

        const addedIds = participants.flatMap(participantIds).filter(id => !ownIds.includes(id));
        if (!addedIds.length) return;
        const selected = sample;
        busy = true;
        try {
            const group = await sock.groupMetadata(groupId);
            if (group.ephemeralDuration || !isAdmin(group, ownIds)) {
                sample = undefined;
                log('HISTORY-PILOT', 'group is no longer eligible for the test');
                return;
            }
            const joined = group.participants.find(participant => participantIds(participant).some(id => addedIds.includes(id)));
            const suffix = group.addressingMode === 'lid' ? '@lid' : '@s.whatsapp.net';
            const receiver = participantIds(joined).find(id => id.endsWith(suffix));
            if (!receiver) return;

            sample = undefined;
            await send(sock, groupId, receiver, selected.record, selected.timestamp);
        } catch {
            log('HISTORY-PILOT', 'could not complete the native history test');
        } finally {
            busy = false;
        }
    });

    log('HISTORY-PILOT', 'waiting for one admin test sample');
}

module.exports = { attachGroupHistoryPilot, sendPilotHistory };
