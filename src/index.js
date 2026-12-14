const TELEGRAM_API = "https://api.telegram.org";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("Telegram channel publisher is running.", { status: 200 });
    }

    if (url.pathname !== "/webhook" || request.method !== "POST") {
      return new Response("Not found", { status: 404 });
    }

    if (!env.BOT_TOKEN || !env.OWNER_ID || !env.WEBHOOK_SECRET || !env.PUBLISHER) {
      return new Response("Worker is not configured", { status: 500 });
    }

    const suppliedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
    if (!constantTimeEqual(suppliedSecret, env.WEBHOOK_SECRET)) {
      return new Response("Unauthorized", { status: 401 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    const message = update.message || update.channel_post || update.edited_message;
    if (!message) return new Response("OK", { status: 200 });

    // The bot accepts content only from the configured owner's private chat.
    if (
      String(message.from?.id || "") !== String(env.OWNER_ID) ||
      message.chat?.type !== "private"
    ) {
      return new Response("OK", { status: 200 });
    }

    try {
      const id = env.PUBLISHER.idFromName("telegram-channel-publisher");
      const stub = env.PUBLISHER.get(id);
      const result = await stub.fetch("https://publisher.internal/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(update)
      });
      if (!result.ok) {
        // Telegram retries non-2xx webhook responses.
        return new Response("Temporary publishing failure", { status: 500 });
      }
      return new Response("OK", { status: 200 });
    } catch {
      return new Response("Temporary publishing failure", { status: 500 });
    }
  }
};

export class PublisherDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.queue = Promise.resolve();
  }

  async fetch(request) {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    // Serialize updates inside this Durable Object to preserve arrival order.
    const task = this.queue.then(() => this.handleUpdate(update));
    this.queue = task.catch(() => {});
    try {
      await task;
      return new Response("OK");
    } catch {
      return new Response("Publishing failed", { status: 500 });
    }
  }

  async handleUpdate(update) {
    const msg = update.message || update.channel_post || update.edited_message;
    if (!msg || !msg.chat) return;

    const updateId = update.update_id;
    const doneKey = updateId == null ? null : `done:${updateId}`;
    const sentMessageKey = `sent-message:${msg.chat.id}:${msg.message_id}`;
    if ((doneKey && await this.state.storage.get(doneKey)) ||
        await this.state.storage.get(sentMessageKey)) return;

    if (msg.media_group_id) {
      const albumKey = `album:${msg.chat.id}:${msg.media_group_id}`;
      const album = (await this.state.storage.get(albumKey)) || [];
      if (!album.some(item => item.message_id === msg.message_id)) {
        album.push({ ...msg, _update_id: updateId });
        album.sort((a, b) => a.message_id - b.message_id);
        await this.state.storage.put(albumKey, album);
      }
      await this.state.storage.setAlarm(Date.now() + 1800);
      return;
    }

    await this.publishSingle(msg);
    await this.state.storage.put(sentMessageKey, true, { expirationTtl: 86400 });
    if (doneKey) await this.state.storage.put(doneKey, true, { expirationTtl: 86400 });
  }

  async alarm() {
    const entries = await this.state.storage.list({ prefix: "album:" });
    for (const [key, messages] of entries) {
      if (!Array.isArray(messages) || messages.length === 0) {
        await this.state.storage.delete(key);
        continue;
      }
      await this.publishAlbum(messages);
      await this.state.storage.delete(key);
      // A flushed album can contain several webhook updates.
      for (const message of messages) {
        await this.state.storage.put(`sent-message:${message.chat.id}:${message.message_id}`, true, {
          expirationTtl: 86400
        });
        if (message._update_id != null) {
          await this.state.storage.put(`done:${message._update_id}`, true, { expirationTtl: 86400 });
        }
      }
    }
  }

  async publishAlbum(messages) {
    const chatId = this.env.CHANNEL_ID;
    if (!chatId) throw new Error("CHANNEL_ID is missing");

    const media = [];
    let captionAssigned = false;
    let fallback = false;

    for (const message of messages) {
      const item = extractAlbumMedia(message);
      if (!item) {
        fallback = true;
        break;
      }
      const mediaItem = { type: item.type, media: item.fileId };
      if (!captionAssigned && (message.caption || this.env.FOOTER)) {
        const caption = appendFooter(message.caption || "", this.env.FOOTER || "");
        if (caption.length > 1024) {
          fallback = true;
          break;
        }
        mediaItem.caption = caption;
        if (Array.isArray(message.caption_entities) && message.caption_entities.length) {
          mediaItem.caption_entities = message.caption_entities;
        }
        captionAssigned = true;
      }
      media.push(mediaItem);
    }

    // Telegram sendMediaGroup accepts 2-10 media items. For unsupported
    // album types or a one-item group, preserve the messages via copyMessage.
    if (fallback || media.length < 2 || media.length > 10) {
      for (const message of messages) await this.publishSingle(message);
      return;
    }

    await this.callTelegram("sendMediaGroup", {
      chat_id: chatId,
      media
    });
  }

  async publishSingle(message) {
    const chatId = this.env.CHANNEL_ID;
    if (!chatId) throw new Error("CHANNEL_ID is missing");

    const footer = this.env.FOOTER || String(chatId);
    if (typeof message.text === "string") {
      const text = appendFooter(message.text, footer);
      const payload = { chat_id: chatId, text };
      if (Array.isArray(message.entities) && message.entities.length) {
        payload.entities = message.entities;
      }
      await this.callTelegram("sendMessage", payload);
      return;
    }

    const caption = message.caption;
    const nextCaption = appendFooter(caption || "", footer);
    const canHaveCaption = Boolean(
      message.photo || message.video || message.animation || message.document ||
      message.audio || message.voice
    );

    const payload = {
      chat_id: chatId,
      from_chat_id: message.chat.id,
      message_id: message.message_id
    };

    if (canHaveCaption && nextCaption.length <= 1024) {
      payload.caption = nextCaption;
      if (Array.isArray(message.caption_entities) && message.caption_entities.length) {
        payload.caption_entities = message.caption_entities;
      }
    }

    await this.callTelegram("copyMessage", payload);

    // Captions have a 1024-character limit. If appending the footer would
    // exceed it, keep the original message intact and publish the footer below.
    if (canHaveCaption && nextCaption.length > 1024 && footer) {
      await this.callTelegram("sendMessage", { chat_id: chatId, text: footer });
    }
  }

  async callTelegram(method, payload) {
    const response = await fetch(`${TELEGRAM_API}/bot${this.env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });

    let data;
    try { data = await response.json(); } catch { throw new Error("Telegram returned invalid JSON"); }
    if (!response.ok || !data.ok) {
      const error = new Error(data.description || `Telegram API error: ${response.status}`);
      error.retryAfter = data.parameters?.retry_after;
      throw error;
    }
    return data.result;
  }
}

function extractAlbumMedia(message) {
  if (Array.isArray(message.photo) && message.photo.length) {
    return { type: "photo", fileId: message.photo[message.photo.length - 1].file_id };
  }
  if (message.video?.file_id) return { type: "video", fileId: message.video.file_id };
  return null;
}

function appendFooter(original, footer) {
  if (!footer) return original;
  if (!original) return footer;
  return `${original}\n\n${footer}`;
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
