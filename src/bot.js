'use strict';

/**
 * WhatsApp connection and message routing.
 *
 * The bot logs in as a linked device of a normal WhatsApp account (the same
 * mechanism as WhatsApp Web), keeps its credentials in `SESSION_DIR`, reconnects
 * automatically and dispatches commands to the handlers through a bounded queue.
 */

const pino = require('pino');
const qrcode = require('qrcode-terminal');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    normalizeMessageContent,
    DisconnectReason
} = require('@whiskeysockets/baileys');
const { log, formatKb } = require('./logger');
const { describeError } = require('./retry');
const { createQueue } = require('./queue');
const { handleStickerCommand, handleTestCommand } = require('./handlers');
const { analyzeIncomingSticker } = require('./whatsapp/inspect');
const { parseVideoUrl, parseTimeRange, formatTimestamp } = require('./media/source-url');
const { attachGroupHistoryPilot } = require('./whatsapp/group-history-pilot');
const { hasGroupHistoryRelay } = require('./whatsapp/group-history-sdk');
const { isChannelPublisher, repostChannelSticker, resolveChannel } = require('./whatsapp/channel');

/** How many processed message ids are remembered to ignore duplicates. */
const SEEN_IDS_LIMIT = 500;

/**
 * Returns the video payload of a message, whether it was sent as a regular
 * video or as a document with a caption.
 *
 * @param {any} content `message.message`
 */
function videoOf(content) {
    return content.videoMessage || content.documentWithCaptionMessage?.message?.videoMessage || null;
}

/**
 * Decides whether a message is a bot command. Pure function.
 *
 * @param {any} message Incoming `WAMessage`.
 * @param {{ command: string, testCommand: string, debug: boolean }} config
 * @returns {{ kind: 'sticker' | 'test', video: any } | { kind: 'help' } | null}
 */
function parseCommand(message, config) {
    if (!message || !message.message) return null;
    const video = videoOf(message.message);
    const text = video ? video.caption : (message.message.conversation ?? message.message.extendedTextMessage?.text);
    const [word, ...args] = String(text ?? '').trim().split(/\s+/);
    const name = word.toLowerCase();
    const channelEnabled = Boolean(config.channelInvite && config.channelPublisherJid);
    const channel = name === '!saluran' && channelEnabled;
    const usageCommand = channel ? '!saluran' : config.command;
    const channelRequest = channel ? { channel: true } : {};

    if (video && config.debug && name === config.testCommand && args.length === 0) return { kind: 'test', video };
    if (channelEnabled && !video && args.length === 0 && (channel || name === '!stopsaluran')) {
        return { kind: 'channel-mode', channel: true, enabled: channel };
    }
    if (name !== usageCommand) return null;
    if (!video && args.length === 0) return { kind: 'help', ...channelRequest };

    let url = null;
    let range = null;
    for (const arg of args) {
        const time = parseTimeRange(arg, config.maxSeconds);
        if (time && 'error' in time) return { kind: 'help', error: time.error, ...channelRequest };
        if (time && !range) { range = time; continue; }
        const link = !video && !url ? parseVideoUrl(arg) : null;
        if (link) { url = link; continue; }
        return { kind: 'help', ...channelRequest, error: video
            ? `"${arg}" bukan format waktu. Contoh: ${usageCommand} 1:20-1:30`
            : `Link "${arg}" tidak didukung. Gunakan link TikTok, YouTube, X, Facebook, atau Reddit.` };
    }
    if (video) return { kind: 'sticker', video, range, ...channelRequest };
    if (!url) return { kind: 'help', error: 'Sertakan link videonya.', ...channelRequest };
    return { kind: 'sticker', url, range, ...channelRequest };
}

function createChannelMode() {
    let session = null;
    return {
        setEnabled(enabled) {
            session = enabled ? (session ?? Symbol()) : null;
        },
        capture() {
            const ticket = session;
            return ticket ? () => session === ticket : null;
        }
    };
}

/**
 * Whether a message is recent. On reconnection WhatsApp replays history; old
 * commands must not be processed again.
 *
 * @param {any} message
 * @param {number} maxAgeSeconds
 * @param {number} [nowMs]
 */
function isFresh(message, maxAgeSeconds, nowMs = Date.now()) {
    return nowMs / 1000 - Number(message.messageTimestamp || 0) <= maxAgeSeconds;
}

/**
 * Remembers ids in insertion order, forgetting the oldest beyond `limit`.
 *
 * @param {number} limit
 */
function createSeenSet(limit) {
    const ids = new Set();
    return {
        /** @returns {boolean} `true` the first time an id is seen. */
        add(id) {
            if (ids.has(id)) return false;
            ids.add(id);
            if (ids.size > limit) ids.delete(ids.values().next().value);
            return true;
        }
    };
}

function helpText({ command, maxSeconds }, error) {
    return [
        ...(error ? [`⚠️ ${error}`, ''] : []),
        'Cara membuat stiker bersuara:',
        `• Kirim video dengan caption ${command}`,
        `• Potong mulai detik tertentu: caption ${command} 1:20 atau ${command} 1:20-1:30`,
        `• Dari link: ${command} <link TikTok/YouTube/X/Facebook/Reddit> 0:05-0:12`,
        `Maksimal ${maxSeconds} detik per stiker; tanpa waktu, diambil dari awal video.`,
        '⏳ Menunggu giliran · ⚙️ Diproses · 📤 Sedang dikirim · ✅ Selesai · ❌ Gagal'
    ].join('\n');
}

async function replyText(sock, message, text) {
    try {
        await sock.sendMessage(message.key.remoteJid, { text }, { quoted: message });
    } catch (error) {
        log('ERR', `could not send a text reply: ${describeError(error)}`);
    }
}

function stickerFailureMessage(step) {
    if (step === 'channel access') return 'Airi belum bisa memverifikasi akses admin ke Sticker Sound.';
    if (step === 'publish channel') return 'Pengiriman ke Sticker Sound belum terkonfirmasi. Periksa saluran sebelum mencoba lagi.';
    if (step === 'repost channel') return 'Stiker belum terkonfirmasi di Sticker Sound. Jika stiker belum muncul, kirim ulang dari WhatsApp.';
    if (step === 'download video') return 'Video gagal diunduh. Coba kirim ulang videonya.';
    if (step === 'download link') {
        return 'Video dari link gagal diambil. Pastikan videonya publik dan waktu potongnya tidak melebihi durasi video.';
    }
    if (step === 'probe video' || step === 'trim video' || step === 'convert (ffmpeg)') {
        return 'Bot gagal mengonversi video ini. Coba kirim video MP4 bersuara yang lebih pendek.';
    }
    if (step === 'upload audio' || step === 'upload sticker' || step === 'send message') {
        return 'Stiker sudah dibuat, tetapi gagal dikirim. Coba kirim ulang videonya sebentar lagi.';
    }
    return 'Bot gagal membuat stiker. Coba kirim ulang video bersuara dengan caption yang sama.';
}

function enqueueStickerCommand({ sock, config, queue, parallelJobs = config.maxParallelJobs }, message, request, handle = handleStickerCommand) {
    const { key } = message;
    // Keep reactions in order without making conversion wait on the network.
    let reactions = Promise.resolve();
    const react = (text) => {
        reactions = reactions.then(async () => {
            await sock.sendMessage(key.remoteJid, { react: { text, key } });
            log('STATUS', `reaction sent ${text}`);
        }).catch((error) => log('ERR', `could not send reaction ${text}: ${describeError(error)}`));
    };

    if (queue.active >= parallelJobs) react('⏳');
    return queue.run(async () => {
        react('⚙️');
        try {
            const sent = await handle({ sock, config, react }, message, request);
            react(sent === null ? '⏹️' : sent ? '✅' : '❌');
            if (sent && request.channel && !request.repost) {
                await replyText(sock, message, 'WhatsApp mengonfirmasi pengiriman stiker ke Sticker Sound.');
            }
        } catch (error) {
            const step = error?.step;
            log('ERR', `failed processing ${key.id} at step "${step || '?'}": ` +
                `${describeError(error)}\n${error?.stack || ''}`);
            react('❌');
            void replyText(sock, message, stickerFailureMessage(step));
        }
    });
}

async function handleChannelRepost({ sock, config, react }, message, { sticker, isCurrent }) {
    if (!isCurrent()) return null;
    let channel;
    try {
        channel = await resolveChannel(sock, config.channelInvite);
    } catch {
        throw Object.assign(new Error('Could not verify channel admin access'), { step: 'channel access' });
    }
    try {
        if (!isCurrent()) return null;
        const sent = await repostChannelSticker(sock, channel.jid, message.key.id, sticker,
            { isCurrent, onPublish: () => react('📤') });
        if (!sent) return null;
        log('OUT', 'existing sticker acknowledged for Sticker Sound');
        return true;
    } catch (error) {
        if (!isCurrent()) return null;
        const detail = error?.output?.statusCode ? ` (status ${error.output.statusCode})` : '';
        throw Object.assign(new Error(`Could not confirm existing sticker publication${detail}`), { step: 'repost channel' });
    }
}

/**
 * Connects to WhatsApp and starts handling messages.
 *
 * @param {ReturnType<typeof import('./config').loadConfig>} config
 */
async function startBot(config) {
    const queue = createQueue(config.maxParallelJobs, {
        onQueued: (pending) => log('QUEUE', `waiting (${pending} pending)`)
    });
    const seen = createSeenSet(SEEN_IDS_LIMIT);
    const channelMode = createChannelMode();
    const channelQueue = createQueue(1);

    const connect = async () => {
        const { state, saveCreds } = await useMultiFileAuthState(config.sessionDir);
        const { version } = await fetchLatestBaileysVersion();
        const sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: ['Ubuntu', 'Chrome', '20.0.04']
        });
        let pairingRequested = false;
        let historyPilotStarted = false;
        let channelChecked = false;

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
            if (qr && config.pairingNumber && !pairingRequested) {
                pairingRequested = true;
                try {
                    const code = await sock.requestPairingCode(config.pairingNumber);
                    log('LOGIN', `Pairing code: ${code}`);
                    log('LOGIN', 'WhatsApp > Linked devices > Link a device > Link with phone number instead, then type the code.');
                } catch (error) {
                    log('ERR', `could not request a pairing code: ${describeError(error)}`);
                }
            } else if (qr && !config.pairingNumber) {
                console.clear();
                console.log('Scan this QR code with WhatsApp (Settings > Linked devices > Link a device):');
                qrcode.generate(qr, { small: true });
            }

            if (connection === 'close') {
                const status = lastDisconnect?.error?.output?.statusCode;
                log('CONNECTION', `closed (code ${status})`);
                if (status === DisconnectReason.loggedOut) {
                    log('CONNECTION', `logged out. Delete the "${config.sessionDir}" folder and start again to link a new session.`);
                    return;
                }
                log('CONNECTION', 'reconnecting...');
                connect().catch((error) => log('ERR', `reconnection failed: ${describeError(error)}`));
            } else if (connection === 'open') {
                log('CONNECTION', `linked. Send a video with the caption ${config.command} to get a sticker with sound.`);
                log('CONFIG', `max ${config.maxSeconds}s | max frames ${config.maxFrames} | audio ${config.audioKbps} kbps | ` +
                    `audio lead ${config.audioLeadMs}ms | reply ${config.replyToMessage ? 'yes' : 'no'} | ` +
                    `save files ${config.saveOutputs ? `yes (${config.outputsDir})` : 'no'} | debug ${config.debug ? 'yes' : 'no'}`);
                if (config.debug) log('CONFIG', `debug: ${config.testCommand} sends audio test variants; incoming sound stickers are analysed.`);
                if (!channelChecked && config.channelInvite && config.channelPublisherJid) {
                    channelChecked = true;
                    void resolveChannel(sock, config.channelInvite).then(({ name }) => {
                        log('CHANNEL', `admin access verified for ${name}`);
                    }).catch(error => {
                        const reason = error?.output?.statusCode
                            ? `WhatsApp API status ${error.output.statusCode}`
                            : error.message;
                        log('CHANNEL', `could not verify admin access: ${reason}`);
                    });
                }
                if (config.groupHistoryPilot && !historyPilotStarted) {
                    historyPilotStarted = true;
                    if (hasGroupHistoryRelay()) {
                        void attachGroupHistoryPilot(sock).catch(() => log('HISTORY-PILOT', 'could not initialize group trigger'));
                    } else {
                        log('HISTORY-PILOT', 'Baileys history relay patch is missing');
                    }
                }
            }
        });

        let incoming = Promise.resolve();
        const onMessages = async ({ messages, type }) => {
            for (const message of messages) {
                if (!message || !message.message || !isFresh(message, config.maxMessageAgeSeconds)) continue;

                const sticker = message.message.stickerMessage;
                if (config.debug && sticker && sticker.fileSha256) {
                    analyzeIncomingSticker(sock, message, sticker)
                        .catch((error) => log('ERR', `analysing incoming sticker: ${describeError(error)}`));
                }

                let command = parseCommand(message, config);
                if (!message.key?.id || !message.key.remoteJid) continue;
                const isCurrent = channelMode.capture();
                const original = isCurrent && normalizeMessageContent(message.message)?.stickerMessage;
                if (!command && original) {
                    command = { kind: 'channel-sticker', channel: true, repost: true, sticker: original, isCurrent };
                }
                if (!command) continue;
                if (command.channel) {
                    if (type !== 'notify') continue;
                    const authorized = await isChannelPublisher(sock, message.key, config.channelPublisherJid).catch(() => false);
                    if (!authorized) continue;
                }
                if (!seen.add(message.key.id)) continue;
                if (command.kind === 'channel-mode') {
                    channelMode.setEnabled(command.enabled);
                    void replyText(sock, message, command.enabled
                        ? 'Mode Sticker Sound aktif. Kirim stiker untuk dipublikasikan. Ketik !stopsaluran untuk berhenti.'
                        : 'Mode Sticker Sound berhenti. Stiker yang belum mulai dipublikasikan dibatalkan.');
                    continue;
                }
                if (command.kind === 'channel-sticker') {
                    void enqueueStickerCommand({ sock, config, queue: channelQueue, parallelJobs: 1 },
                        message, command, handleChannelRepost);
                    continue;
                }
                if (command.kind === 'help') {
                    const helpConfig = command.channel ? { ...config, command: '!saluran' } : config;
                    void replyText(sock, message, helpText(helpConfig, command.error));
                    continue;
                }

                const { video } = command;
                const sender = message.key.fromMe ? 'me' : (message.key.participant || message.key.remoteJid);
                const range = command.range ? ` | range=${formatTimestamp(command.range.start)}+${command.range.length}s` : '';
                log('IN', `${command.kind} command | chat=${message.key.remoteJid} | from=${sender} | ` + (video
                    ? `video=${video.seconds ?? '?'}s ${formatKb(Number(video.fileLength || 0))} ${video.width ?? '?'}x${video.height ?? '?'}`
                    : `link=${new URL(command.url).hostname}`) + range);

                if (command.kind === 'sticker') {
                    void enqueueStickerCommand({ sock, config, queue }, message, command);
                    continue;
                }

                queue.run(() => handleTestCommand({ sock, config }, message, video))
                    .catch((error) => log('ERR', `failed processing ${message.key.id} at step "${error.step || '?'}": ` +
                        `${describeError(error)}\n${error.stack || ''}`));
            }
        };
        sock.ev.on('messages.upsert', data => {
            incoming = incoming.then(() => onMessages(data)).catch(error => {
                log('ERR', `could not route incoming messages: ${describeError(error)}`);
            });
        });
    };

    await connect();
}

module.exports = { startBot, parseCommand, isFresh, createSeenSet, createChannelMode, videoOf, enqueueStickerCommand };
