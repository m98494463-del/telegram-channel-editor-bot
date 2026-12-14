# Telegram Channel Editor Bot

A Telegram bot running on Cloudflare Workers. Send a message to the bot in a private chat and it republishes the content to the configured channel, appending a footer. Only the configured owner can use it.

Photo/video albums are buffered briefly in a Cloudflare Durable Object and sent using Telegram's `sendMediaGroup`, so an album remains an album rather than becoming separate channel posts.

## Features

- Owner-only private-chat publishing.
- Text messages and supported media are copied to the destination channel.
- Appends `FOOTER`; if it is not configured, uses `CHANNEL_ID`.
- Groups photo/video messages with the same Telegram `media_group_id` into one channel album.
- Preserves message order and existing Telegram text/caption entities when appending the footer.
- No external database or third-party service.

## Requirements

- A Telegram bot token from BotFather.
- A destination channel where the bot is an administrator with permission to post.
- A Cloudflare account with Workers and Durable Objects enabled.
- Node.js and Wrangler.

## 1. Install Wrangler

```bash
npm install --save-dev wrangler
npx wrangler login
```

## 2. Configure secrets

Set these as Worker secrets (do not commit them to Git):

```bash
npx wrangler secret put BOT_TOKEN
npx wrangler secret put OWNER_ID
npx wrangler secret put CHANNEL_ID
npx wrangler secret put WEBHOOK_SECRET
```

Optional footer:

```bash
npx wrangler secret put FOOTER
```

Use a random webhook secret containing 1-256 characters from Telegram's supported set: letters, digits, underscore, and hyphen. The owner ID is the numeric Telegram user ID. The channel ID is usually a negative number such as `-1001234567890`, or a public channel username such as `@my_channel`.

If `FOOTER` is omitted, the channel ID is appended to the content.

## 3. Deploy

```bash
npx wrangler deploy
```

Copy the deployed Worker URL, for example:

```
https://telegram-channel-editor-bot.<your-subdomain>.workers.dev
```

## 4. Set the Telegram webhook

Replace the placeholders below. Use the same secret value entered for `WEBHOOK_SECRET`.

```bash
curl -X POST "https://api.telegram.org/bot< BOT_TOKEN >/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<your-worker-url>/webhook",
    "secret_token": "<WEBHOOK_SECRET>",
    "max_connections": 1,
    "allowed_updates": ["message"]
  }'
```

Remove the spaces inside `< BOT_TOKEN >` when replacing the placeholder. Telegram should return `{"ok":true,"result":true,...}`.

To check the webhook:

```bash
curl "https://api.telegram.org/bot< BOT_TOKEN >/getWebhookInfo"
```

## 5. Use

1. Add the bot as an administrator to the destination channel and grant posting permission.
2. Open a private chat with the bot.
3. Send text, a photo, a video, or a photo/video album.
4. Only messages sent by the configured `OWNER_ID` in a private chat are processed.

## Album behavior and limitations

- The Worker waits about 1.8 seconds after the latest album item before flushing the group. Telegram webhooks are configured with `max_connections: 1` to reduce out-of-order delivery.
- Telegram's `sendMediaGroup` supports 2-10 items. This implementation uses it for photo/video albums. Unsupported media groups and groups outside that size range fall back to copying the messages individually.
- A footer is appended to the first album caption. If no item has a caption, the footer is used as the first item's caption.
- Telegram limits captions to 1024 characters. If appending a footer would exceed that limit for a single media message, the original media is copied and the footer is sent as a separate text message.
- Stickers, polls, contacts, locations, and other message types are copied where Telegram's `copyMessage` supports them. Telegram does not allow captions on every message type, so those types cannot always carry a footer.
- Telegram and Cloudflare impose rate, payload, execution, and storage limits. This is not an unlimited-throughput service.

## Storage

There is no external database. A Durable Object uses its built-in storage temporarily to collect album items across separate webhook requests and flush them together. This temporary state is necessary because Cloudflare Worker memory is not shared or persistent between invocations. It is not intended as a permanent archive of channel posts.

## Security

- Never commit `BOT_TOKEN`, `WEBHOOK_SECRET`, or other credentials.
- The webhook validates Telegram's `X-Telegram-Bot-Api-Secret-Token` header.
- The bot accepts only the configured owner's private-chat messages.
- If a secret is exposed, rotate it in Cloudflare and update the Telegram webhook.

## Local development

Create a local `.dev.vars` file (ignored by Git):

```dotenv
BOT_TOKEN=...
OWNER_ID=123456789
CHANNEL_ID=-1001234567890
WEBHOOK_SECRET=replace_with_random_secret
FOOTER=@your_channel
```

Then run:

```bash
npx wrangler dev
```

For webhook testing, expose the local Worker through a secure tunnel and set Telegram's webhook URL to that public HTTPS endpoint.
