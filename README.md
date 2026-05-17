# WP Automation by Ritik

A low-cost WhatsApp Automation/CRM backend designed for **Hostinger Node.js hosting**. It uses WhatsApp QR login via Baileys, so it does **not** need Docker, PostgreSQL, Redis, Meta Cloud API, or Chromium.

> ⚠️ QR-login WhatsApp automation is unofficial and may violate WhatsApp terms. Use carefully, avoid spam, and prefer opt-in contacts.

## Features

- WhatsApp QR login dashboard
- Send WhatsApp messages by API or dashboard
- Receive and store recent inbound/outbound messages
- Contact/lead CRM with tags, notes, status, source, value
- Simple automation rules:
  - welcome auto-reply
  - keyword auto-replies
  - office-hours fallback
- Broadcast endpoint with rate limiting
- File-based JSON storage for cheap hosting
- Hostinger-compatible Node.js app structure
- No browser/Chromium dependency

## Quick start locally

```bash
npm install
cp .env.example .env
npm start
```

Open <http://localhost:3000>, scan the QR from WhatsApp → Linked devices.

## Hostinger Node.js deployment

1. Create a Node.js app in Hostinger.
2. Set startup file to:
   ```text
   src/server.js
   ```
3. Connect this GitHub repo.
4. Add environment variable:
   ```text
   API_KEY=your-long-secret-key
   ```
5. Run install/build from Hostinger panel if prompted:
   ```bash
   npm install --omit=dev
   ```
6. Restart the Node app.
7. Open your domain and scan the QR.

## API

Pass your API key as either:

```http
x-api-key: your-key
```

or:

```http
Authorization: Bearer your-key
```

### Status

```http
GET /health
GET /api/status
```

### Send message

```http
POST /api/send
{
  "to": "919876543210",
  "message": "Hello from CRM"
}
```

### Contacts

```http
GET /api/contacts
POST /api/contacts
{
  "phone": "919876543210",
  "name": "Amit",
  "tags": ["lead"],
  "status": "new",
  "notes": "Interested in demo"
}
```

### Broadcast

```http
POST /api/broadcast
{
  "recipients": ["919876543210", "919999999999"],
  "message": "Today offer: ...",
  "delayMs": 2500
}
```

## Business positioning from the PDF idea

This project is built for freelancers, tutors, small businesses, service providers, and WhatsApp Business users who want a cheap alternative to monthly CRM SaaS tools.

