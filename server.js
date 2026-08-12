/**
 * server.js
 * Node + Express server with Telegram bot (polling) integration.
 *
 * Endpoints:
 *  - POST /api/submit         { countryCode, phone } -> { sessionId }
 *  - GET  /api/session/:id    -> { id, status, code? }
 *
 * Telegram:
 *  - On new session, server sends admin a message with inline button callback_data "send:{sessionId}"
 *  - Admin clicking that inline button triggers callback_query; server generates an 8-char code and sets session.status = 'code_sent'
 *
 * IMPORTANT: Set TELEGRAM_BOT_TOKEN and ADMIN_CHAT_ID in .env
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const TelegramBot = require('node-telegram-bot-api');

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID ? parseInt(process.env.ADMIN_CHAT_ID, 10) : null;
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const SESSION_TTL_MINUTES = process.env.SESSION_TTL_MINUTES ? Number(process.env.SESSION_TTL_MINUTES) : 10;
const RATE_WINDOW_MINUTES = process.env.RATE_WINDOW_MINUTES ? Number(process.env.RATE_WINDOW_MINUTES) : 10;
const MAX_SUBMISSIONS_PER_WINDOW = process.env.MAX_SUBMISSIONS_PER_WINDOW ? Number(process.env.MAX_SUBMISSIONS_PER_WINDOW) : 5;

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// In-memory stores (demo)
const sessions = {}; // sessionId -> session object
const rateMap = {}; // phoneKey -> [timestamp,...]

// cleanup expired sessions and old rate entries
setInterval(() => {
  const now = Date.now();
  const ttl = SESSION_TTL_MINUTES * 60 * 1000;
  for (const id of Object.keys(sessions)) {
    if (sessions[id].createdAt + ttl < now) {
      delete sessions[id];
    }
  }
  const rateWindowMs = RATE_WINDOW_MINUTES * 60 * 1000;
  for (const key of Object.keys(rateMap)) {
    rateMap[key] = rateMap[key].filter(ts => ts + rateWindowMs > now);
    if (rateMap[key].length === 0) delete rateMap[key];
  }
}, 60 * 1000);

// Telegram bot (polling for demo)
let bot = null;
if (TELEGRAM_BOT_TOKEN) {
  bot = new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: true });

  bot.on('callback_query', async (callbackQuery) => {
    const data = callbackQuery.data || '';
    const msg = callbackQuery.message;
    try {
      if (data.startsWith('send:')) {
        const sessionId = data.split(':')[1];
        if (!sessions[sessionId]) {
          await bot.answerCallbackQuery(callbackQuery.id, { text: 'Session not found or expired.' });
          return;
        }
        const code = generateCode();
        sessions[sessionId].code = code;
        sessions[sessionId].status = 'code_sent';
        sessions[sessionId].codeSentAt = Date.now();

        await bot.answerCallbackQuery(callbackQuery.id, { text: `Code sent for session ${sessionId}` });

        // Optionally edit original message to show that code was sent
        if (msg && msg.chat && msg.message_id) {
          try {
            await bot.editMessageText(`✅ Code sent for session ${sessionId}\nCode: ${code}`, {
              chat_id: msg.chat.id,
              message_id: msg.message_id
            });
          } catch (e) {
            // ignore edit errors
          }
        }

        // send a confirmation message to admin
        if (ADMIN_CHAT_ID) {
          try { await bot.sendMessage(ADMIN_CHAT_ID, `Code generated for session ${sessionId}:\n${code}`); } catch (e) {}
        }
      }
    } catch (err) {
      console.error('callback_query handling error:', err);
    }
  });

  // manual admin command: /send <sessionId> <CODE>
  bot.onText(/\/send\s+(\S+)\s+(\S+)/, (msg, match) => {
    const chatId = msg.chat.id;
    const sessionId = match[1];
    const code = match[2];
    if (!sessions[sessionId]) {
      bot.sendMessage(chatId, 'Session not found or expired.');
      return;
    }
    sessions[sessionId].code = String(code).toUpperCase().slice(0, 8);
    sessions[sessionId].status = 'code_sent';
    sessions[sessionId].codeSentAt = Date.now();
    bot.sendMessage(chatId, `Manual code set for session ${sessionId}: ${sessions[sessionId].code}`);
  });

  bot.onText(/\/start/, (msg) => {
    bot.sendMessage(msg.chat.id, 'Bot running. Use server notifications to send codes.');
  });

  console.log('Telegram bot started (polling).');
} else {
  console.warn('TELEGRAM_BOT_TOKEN not set. Bot will not run.');
}

// helpers
function generateCode() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

function checkRateLimit(phoneKey) {
  const now = Date.now();
  const windowMs = RATE_WINDOW_MINUTES * 60 * 1000;
  if (!rateMap[phoneKey]) rateMap[phoneKey] = [];
  rateMap[phoneKey] = rateMap[phoneKey].filter(ts => ts + windowMs > now);
  if (rateMap[phoneKey].length >= MAX_SUBMISSIONS_PER_WINDOW) {
    return false;
  }
  rateMap[phoneKey].push(now);
  return true;
}

/*
  POST /api/submit
  Body: { countryCode: "880", phone: "17xxxxxxx" }
  Response: { sessionId }
*/
app.post('/api/submit', (req, res) => {
  const { countryCode, phone } = req.body || {};
  if (!countryCode || !phone) {
    return res.status(400).json({ error: 'countryCode and phone required' });
  }
  const cc = String(countryCode).replace(/\D/g, '');
  const digits = String(phone).replace(/\D/g, '');
  if (!/^\d{6,15}$/.test(digits)) {
    return res.status(400).json({ error: 'invalid phone number' });
  }

  const phoneKey = `${cc}${digits}`;
  if (!checkRateLimit(phoneKey)) {
    return res.status(429).json({ error: 'too many requests for this number, try later' });
  }

  const sessionId = uuidv4();
  sessions[sessionId] = {
    id: sessionId,
    countryCode: cc,
    phone: digits,
    createdAt: Date.now(),
    status: 'waiting',
    code: null,
    codeSentAt: null
  };

  // Notify admin via Telegram (inline button)
  if (bot && ADMIN_CHAT_ID) {
    const phoneDisplay = `+${cc}${digits}`;
    const text = `New link request\nPhone: ${phoneDisplay}\nSession: ${sessionId}`;
    bot.sendMessage(ADMIN_CHAT_ID, text, {
      reply_markup: {
        inline_keyboard: [
          [{ text: '/send', callback_data: `send:${sessionId}` }]
        ]
      }
    }).catch(err => console.error('Telegram send error:', err));
  }

  return res.json({ sessionId });
});

/*
  GET /api/session/:id
*/
app.get('/api/session/:id', (req, res) => {
  const id = req.params.id;
  const s = sessions[id];
  if (!s) return res.status(404).json({ error: 'session not found' });
  return res.json({ id: s.id, status: s.status, code: s.code });
});

// start server
app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
  if (!TELEGRAM_BOT_TOKEN) console.log('Bot token not set; Telegram bot not running.');
  if (!ADMIN_CHAT_ID) console.log('Admin chat id not set; admin will not receive messages.');
});
