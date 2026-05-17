require('dotenv').config();

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const P = require('pino');
const QRCode = require('qrcode');
const {
  default: makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || 'change-this-long-random-key';
const APP_NAME = process.env.APP_NAME || 'WP Automation by Ritik';
const BUSINESS_NAME = process.env.BUSINESS_NAME || 'Your Business';
const WELCOME_MESSAGE = process.env.WELCOME_MESSAGE || 'Hi! Thanks for messaging us. How can we help you today?';

const DATA_DIR = process.env.DATA_DIR || path.join(process.env.HOME || process.cwd(), '.wp-automation-by-ritik');
const AUTH_DIR = path.join(DATA_DIR, 'auth');
const DB_FILE = path.join(DATA_DIR, 'crm.json');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(AUTH_DIR, { recursive: true });

const defaultDb = () => ({
  contacts: {},
  messages: [],
  followUps: [],
  templates: [
    { id: 'welcome', name: 'Welcome', text: 'Hi {{name}}, thanks for contacting us. How can we help you today?' },
    { id: 'followup', name: 'Follow-up', text: 'Hi {{name}}, just following up on your enquiry. Are you available for a quick chat?' },
    { id: 'offer', name: 'Offer', text: 'Hi {{name}}, we have a special offer today. Reply YES to know more.' }
  ],
  campaigns: [],
  tasks: [],
  integrations: { googleSheetsWebhook: '', zapierWebhook: '', makeWebhook: '' },
  automations: [
    { id: 'welcome', type: 'welcome', enabled: true, message: WELCOME_MESSAGE },
    { id: 'pricing', type: 'keyword', enabled: true, keyword: 'price', message: 'Please share your requirement and our team will send pricing shortly.' },
    { id: 'demo', type: 'keyword', enabled: true, keyword: 'demo', message: 'Sure — please share your preferred time for a demo.' }
  ],
  settings: { appName: APP_NAME, businessName: BUSINESS_NAME }
});

function readDb() {
  try { return { ...defaultDb(), ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; }
  catch (_) { const db = defaultDb(); writeDb(db); return db; }
}
function writeDb(db) { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }
function now() { return new Date().toISOString(); }
function normalizeJid(input) {
  const raw = String(input || '').trim();
  if (raw.includes('@')) return raw;
  const digits = raw.replace(/\D/g, '');
  if (!digits) throw new Error('Valid WhatsApp number is required');
  return `${digits}@s.whatsapp.net`;
}
function cleanPhone(jid) { return String(jid || '').replace('@s.whatsapp.net', '').replace('@g.us', ''); }
function csvEscape(value) { return '"' + String(value ?? '').replace(/"/g, '""') + '"'; }
async function postWebhook(url, payload) {
  if (!url) return;
  try {
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  } catch (e) { lastError = e.message; }
}
function requireAuth(req, res, next) {
  const supplied = req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (supplied === API_KEY) return next();
  return res.status(401).json({ ok: false, error: 'Unauthorized' });
}
function upsertContact(jid, patch = {}) {
  const db = readDb();
  const existing = db.contacts[jid] || { jid, phone: cleanPhone(jid), status: 'new', tags: [], notes: '', value: '', source: 'whatsapp', nextFollowUpAt: '', createdAt: now() };
  db.contacts[jid] = { ...existing, ...patch, jid, phone: cleanPhone(jid), updatedAt: now() };
  writeDb(db);
  postWebhook(db.integrations?.googleSheetsWebhook || db.integrations?.zapierWebhook || db.integrations?.makeWebhook, { event: 'contact.updated', contact: db.contacts[jid] });
  return db.contacts[jid];
}
function addMessage(message) {
  const db = readDb();
  const saved = { ...message, timestamp: message.timestamp || now() };
  db.messages.unshift(saved);
  db.messages = db.messages.slice(0, 1000);
  writeDb(db);
  postWebhook(db.integrations?.googleSheetsWebhook || db.integrations?.zapierWebhook || db.integrations?.makeWebhook, { event: 'message.created', message: saved });
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function id(prefix='id') { return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2,8)}`; }
function renderTemplate(text, contact = {}) {
  return String(text || '').replace(/{{\s*(\w+)\s*}}/g, (_, key) => contact[key] || contact.phone || '');
}
function analytics(db) {
  const contacts = Object.values(db.contacts);
  const byStatus = contacts.reduce((a,c)=>{a[c.status||'new']=(a[c.status||'new']||0)+1;return a;},{});
  const byTag = contacts.flatMap(c=>c.tags||[]).reduce((a,t)=>{a[t]=(a[t]||0)+1;return a;},{});
  const today = new Date().toISOString().slice(0,10);
  return {
    contacts: contacts.length,
    messages: db.messages.length,
    inbound: db.messages.filter(m=>!m.fromMe).length,
    outbound: db.messages.filter(m=>m.fromMe).length,
    dueFollowUps: contacts.filter(c=>c.nextFollowUpAt && String(c.nextFollowUpAt).slice(0,10) <= today).length,
    campaigns: db.campaigns.length,
    byStatus,
    byTag
  };
}

let sock = null;
let connection = 'starting';
let qrRaw = null;
let qrDataUrl = null;
let lastError = null;
let startedAt = now();
let reconnectTimer = null;

async function sendText(to, message) {
  if (!sock || connection !== 'open') throw new Error('WhatsApp is not connected. Scan QR first.');
  const target = normalizeJid(to);
  const result = await sock.sendMessage(target, { text: message });
  upsertContact(target, { lastMessage: message, lastDirection: 'outbound' });
  addMessage({ id: result?.key?.id, jid: target, phone: cleanPhone(target), fromMe: true, text: message, type: 'text' });
  return { to: target, id: result?.key?.id };
}

async function runAutomations(jid, text) {
  const db = readDb();
  const contact = db.contacts[jid] || {};
  const lower = text.toLowerCase();

  for (const rule of db.automations.filter(r => r.enabled)) {
    if (rule.type === 'welcome' && !contact.welcomedAt && !contact.lastDirection) {
      await sendText(jid, rule.message);
      upsertContact(jid, { welcomedAt: now() });
      return;
    }
    if (rule.type === 'keyword' && rule.keyword && lower.includes(String(rule.keyword).toLowerCase())) {
      await sendText(jid, rule.message);
      return;
    }
  }
}

async function startWhatsApp() {
  clearTimeout(reconnectTimer);
  connection = 'starting';
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    browser: [APP_NAME, 'Chrome', '1.0.0'],
    logger: P({ level: process.env.LOG_LEVEL || 'silent' })
  });

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async ({ connection: state, lastDisconnect, qr }) => {
    if (qr) {
      qrRaw = qr;
      qrDataUrl = await QRCode.toDataURL(qr, { width: 460, margin: 2, errorCorrectionLevel: 'M' });
      connection = 'qr';
    }
    if (state) connection = state;
    if (state === 'open') { qrRaw = null; qrDataUrl = null; lastError = null; }
    if (state === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      lastError = lastDisconnect?.error?.message || String(lastDisconnect?.error || 'Disconnected');
      if (code !== DisconnectReason.loggedOut) reconnectTimer = setTimeout(() => startWhatsApp().catch(console.error), 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const m of messages || []) {
      const remoteJid = m.key?.remoteJid;
      const text = m.message?.conversation || m.message?.extendedTextMessage?.text || m.message?.imageMessage?.caption || '';
      if (!remoteJid || !text) continue;
      const fromMe = !!m.key?.fromMe;
      upsertContact(remoteJid, { lastMessage: text, lastDirection: fromMe ? 'outbound' : 'inbound' });
      addMessage({ id: m.key?.id, jid: remoteJid, phone: cleanPhone(remoteJid), fromMe, text, type: 'text' });
      if (!fromMe) runAutomations(remoteJid, text).catch(err => { lastError = err.message; });
    }
  });
}

app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/health', (req, res) => res.json({ ok: true, app: APP_NAME, connection, dataDir: DATA_DIR, startedAt, timestamp: now() }));
app.get('/api/status', requireAuth, (req, res) => res.json({ ok: true, connection, qrAvailable: !!qrDataUrl, lastError, startedAt }));
app.get('/qr.png', (req, res) => {
  if (!qrDataUrl) return res.status(404).json({ ok: false, error: 'QR not available', connection });
  const img = Buffer.from(qrDataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');
  res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': img.length });
  res.end(img);
});

app.get('/api/messages', requireAuth, (req, res) => res.json({ ok: true, messages: readDb().messages }));
app.get('/api/contacts', requireAuth, (req, res) => {
  const db = readDb();
  let contacts = Object.values(db.contacts);
  if (req.query.status) contacts = contacts.filter(c => c.status === req.query.status);
  if (req.query.tag) contacts = contacts.filter(c => (c.tags || []).includes(req.query.tag));
  if (req.query.q) { const q = String(req.query.q).toLowerCase(); contacts = contacts.filter(c => JSON.stringify(c).toLowerCase().includes(q)); }
  res.json({ ok: true, contacts });
});
app.get('/api/contacts.csv', requireAuth, (req, res) => {
  const rows = Object.values(readDb().contacts);
  const headers = ['phone','name','status','tags','source','value','nextFollowUpAt','notes','lastMessage','updatedAt'];
  const csv = [headers.join(','), ...rows.map(c => headers.map(h => csvEscape(Array.isArray(c[h]) ? c[h].join('|') : c[h])).join(','))].join('\n');
  res.setHeader('content-type', 'text/csv');
  res.setHeader('content-disposition', 'attachment; filename=contacts.csv');
  res.send(csv);
});
app.post('/api/contacts', requireAuth, (req, res) => {
  try {
    const id = normalizeJid(req.body.jid || req.body.phone || req.body.to);
    res.json({ ok: true, contact: upsertContact(id, req.body) });
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});
app.delete('/api/contacts/:jid', requireAuth, (req, res) => {
  const db = readDb();
  delete db.contacts[normalizeJid(req.params.jid)];
  writeDb(db);
  res.json({ ok: true });
});
app.get('/api/followups', requireAuth, (req, res) => {
  const db = readDb();
  const contacts = Object.values(db.contacts).filter(c => c.nextFollowUpAt).sort((a,b) => String(a.nextFollowUpAt).localeCompare(String(b.nextFollowUpAt)));
  res.json({ ok: true, followUps: contacts });
});
app.post('/api/followups', requireAuth, (req, res) => {
  try {
    const id = normalizeJid(req.body.jid || req.body.phone || req.body.to);
    const contact = upsertContact(id, { nextFollowUpAt: req.body.nextFollowUpAt || req.body.date, followUpNote: req.body.note || req.body.followUpNote || '' });
    res.json({ ok: true, contact });
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});
app.get('/api/integrations', requireAuth, (req, res) => res.json({ ok: true, integrations: readDb().integrations }));
app.put('/api/integrations', requireAuth, (req, res) => {
  const db = readDb();
  db.integrations = { ...db.integrations, ...req.body };
  writeDb(db);
  res.json({ ok: true, integrations: db.integrations });
});
app.get('/api/automations', requireAuth, (req, res) => res.json({ ok: true, automations: readDb().automations }));
app.put('/api/automations', requireAuth, (req, res) => {
  const db = readDb();
  db.automations = Array.isArray(req.body.automations) ? req.body.automations : db.automations;
  writeDb(db);
  res.json({ ok: true, automations: db.automations });
});

app.get('/api/analytics', requireAuth, (req, res) => {
  const db = readDb();
  res.json({ ok: true, analytics: analytics(db) });
});
app.get('/api/templates', requireAuth, (req, res) => res.json({ ok: true, templates: readDb().templates }));
app.post('/api/templates', requireAuth, (req, res) => {
  const db = readDb();
  const template = { id: req.body.id || id('tpl'), name: req.body.name || 'Untitled', text: req.body.text || '' };
  db.templates = [template, ...db.templates.filter(t => t.id !== template.id)];
  writeDb(db);
  res.json({ ok: true, template });
});
app.delete('/api/templates/:id', requireAuth, (req, res) => {
  const db = readDb();
  db.templates = db.templates.filter(t => t.id !== req.params.id);
  writeDb(db);
  res.json({ ok: true });
});
app.get('/api/tasks', requireAuth, (req, res) => res.json({ ok: true, tasks: readDb().tasks }));
app.post('/api/tasks', requireAuth, (req, res) => {
  const db = readDb();
  const task = { id: req.body.id || id('task'), title: req.body.title || 'Follow up', phone: req.body.phone || '', dueAt: req.body.dueAt || req.body.date || '', done: !!req.body.done, createdAt: now() };
  db.tasks = [task, ...db.tasks.filter(t => t.id !== task.id)];
  writeDb(db);
  res.json({ ok: true, task });
});
app.put('/api/tasks/:id', requireAuth, (req, res) => {
  const db = readDb();
  db.tasks = db.tasks.map(t => t.id === req.params.id ? { ...t, ...req.body, updatedAt: now() } : t);
  writeDb(db);
  res.json({ ok: true, tasks: db.tasks });
});
app.get('/api/campaigns', requireAuth, (req, res) => res.json({ ok: true, campaigns: readDb().campaigns }));
app.post('/api/campaigns', requireAuth, async (req, res) => {
  const db = readDb();
  const contacts = Object.values(db.contacts);
  let recipients = Array.isArray(req.body.recipients) ? req.body.recipients : [];
  if (!recipients.length && req.body.tag) recipients = contacts.filter(c => (c.tags || []).includes(req.body.tag)).map(c => c.jid);
  if (!recipients.length && req.body.status) recipients = contacts.filter(c => c.status === req.body.status).map(c => c.jid);
  const template = db.templates.find(t => t.id === req.body.templateId);
  const rawMessage = req.body.message || template?.text || '';
  const delayMs = Math.max(Number(req.body.delayMs || 3000), 1500);
  const campaign = { id: id('camp'), name: req.body.name || 'Campaign', createdAt: now(), recipients: recipients.length, sent: 0, failed: 0, results: [] };
  db.campaigns.unshift(campaign); writeDb(db);
  for (const to of recipients) {
    try {
      const target = normalizeJid(to); const contact = readDb().contacts[target] || { phone: cleanPhone(target) };
      const result = await sendText(target, renderTemplate(rawMessage, contact));
      campaign.sent++; campaign.results.push({ to: target, ok: true, id: result.id });
    } catch (e) { campaign.failed++; campaign.results.push({ to, ok: false, error: e.message }); }
    const latest = readDb(); latest.campaigns = latest.campaigns.map(c => c.id === campaign.id ? campaign : c); writeDb(latest);
    await sleep(delayMs);
  }
  res.json({ ok: true, campaign });
});
app.post('/api/send', requireAuth, async (req, res) => {
  try { res.json({ ok: true, result: await sendText(req.body.to || req.body.phone || req.body.jid, req.body.message || req.body.text) }); }
  catch (e) { res.status(409).json({ ok: false, error: e.message, connection }); }
});
app.post('/api/broadcast', requireAuth, async (req, res) => {
  const recipients = Array.isArray(req.body.recipients) ? req.body.recipients : [];
  const message = String(req.body.message || '').trim();
  const delayMs = Math.max(Number(req.body.delayMs || 2500), 1500);
  if (!recipients.length || !message) return res.status(400).json({ ok: false, error: 'recipients[] and message are required' });
  const results = [];
  for (const to of recipients) {
    try { results.push({ to, ok: true, result: await sendText(to, message) }); }
    catch (e) { results.push({ to, ok: false, error: e.message }); }
    await sleep(delayMs);
  }
  res.json({ ok: true, results });
});
app.post('/api/reconnect', requireAuth, async (req, res) => { await startWhatsApp(); res.json({ ok: true }); });
app.post('/api/logout', requireAuth, async (req, res) => { if (sock) await sock.logout(); res.json({ ok: true }); });

app.listen(PORT, () => console.log(`${APP_NAME} running on port ${PORT}`));
startWhatsApp().catch(err => { lastError = err.message; console.error(err); });
