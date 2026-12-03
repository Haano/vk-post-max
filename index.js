const { VK } = require("vk-io");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { Bot, Keyboard } = require("@maxhub/max-bot-api");
require("dotenv").config();

if (typeof global.fetch === "undefined") global.fetch = require("node-fetch");

const VK_GROUP_ID = process.env.VK_GROUP_ID;
const MAX_CHAT_ID = process.env.MAX_CHAT_ID;

// ========== АДМИНЫ ==========
const ADMIN_IDS = (process.env.ADMIN_IDS || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);

function isAdmin(userId) {
  return ADMIN_IDS.includes(String(userId));
}

// ========== VK: ОСНОВНОЙ + СЕРВИСНЫЙ КЛЮЧ ДЛЯ ЧТЕНИЯ СТЕНЫ ==========
const vk = new VK({
  token: process.env.VK_GROUP_TOKEN,
  pollingGroupId: VK_GROUP_ID,
});

const vkReader = new VK({
  token: process.env.VK_SERVICE_TOKEN,
});

const bot = new Bot(process.env.MAX_BOT_TOKEN);

// ========== СОСТОЯНИЕ ==========
let lastPost = null;
let lastPostError = null;
let isBotHealthy = true;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 5;

let lastHandledPostKey = null;
let fallbackTimer = null;
let watchdogTimer = null;
const FALLBACK_INTERVAL_MS = 2 * 60 * 1000;
const FALLBACK_COUNT = 5;
const WATCHDOG_INTERVAL_MS = 5 * 60 * 1000;

// NEW: набор уже обработанных постов — защита от дублей (long polling
// иногда присылает одно и то же событие дважды)
const processedKeys = new Set();
const PROCESSED_LIMIT = 500;

// NEW: сохранение состояния на диск — чтобы после рестарта бота
// не потерять информацию о последнем обработанном посте и lastPost
const STATE_FILE = path.join(__dirname, "bot_state.json");

function saveState() {
  try {
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify({
        lastHandledPostKey,
        lastPost,
      }),
    );
  } catch (e) {
    console.error(`⚠️ Не удалось сохранить состояние: ${e.message}`);
  }
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const data = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (data.lastHandledPostKey) lastHandledPostKey = data.lastHandledPostKey;
    if (data.lastPost) lastPost = data.lastPost;
    if (lastHandledPostKey) {
      console.log(`ℹ️ Восстановлено состояние из файла: ${lastHandledPostKey}`);
    }
  } catch (e) {
    console.error(`⚠️ Не удалось загрузить состояние: ${e.message}`);
  }
}

function rememberPostKey(key) {
  processedKeys.add(key);
  if (processedKeys.size > PROCESSED_LIMIT) {
    const it = processedKeys.values();
    // удаляем самые старые ключи
    for (let i = 0; i < PROCESSED_LIMIT / 2; i++) {
      const next = it.next();
      if (next.done) break;
      processedKeys.delete(next.value);
    }
  }
}

// ========== КЛАВИАТУРЫ ==========
const adminKeyboard = Keyboard.inlineKeyboard([
  [Keyboard.button.callback("🔄 Попробовать еще раз", "retry_last_post")],
  [Keyboard.button.callback("📥 Последние посты из VK", "pick_last_posts")],
  [Keyboard.button.callback("📊 Статус бота", "bot_status")],
]);

const mainMenuKeyboard = adminKeyboard;

// ========== RETRY ==========
async function withRetry(fn, maxRetries = 3, delay = 1000) {
  let lastError;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      console.log(
        `⚠️ Попытка ${attempt}/${maxRetries} не удалась: ${error.message}`,
      );
      if (attempt < maxRetries) {
        const waitTime = delay * Math.pow(2, attempt - 1);
        console.log(`⏳ Ожидание ${waitTime}мс перед повторной попыткой...`);
        await new Promise((resolve) => setTimeout(resolve, waitTime));
      }
    }
  }
  throw lastError;
}

// ========== ВСПОМОГАТЕЛЬНЫЕ ==========
function fixVKLinks(text) {
  if (!text) return "";
  return text.replace(/\[#alias\|([^|\]]+)\|([^|\]]+)\]/g, "$2");
}

function getVKPostLink(post) {
  const ownerId = post.owner_id ?? `-${VK_GROUP_ID}`;
  return `https://vk.com/wall${ownerId}_${post.id}`;
}

function hasVideo(post) {
  if (!post.attachments) return false;
  return post.attachments.some((attach) => attach.type === "video");
}

function getBestPhoto(photo) {
  if (!photo?.sizes) return null;
  return photo.sizes.reduce((a, b) =>
    (b.width || 0) * (b.height || 0) > (a.width || 0) * (a.height || 0) ? b : a,
  ).url;
}

function escapeMarkdown(text) {
  if (!text) return "";
  return String(text).replace(/[*_`[\]]/g, "\\$&");
}

function previewText(text, max = 60) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "(без текста)";
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

function formatDate(timestamp) {
  if (!timestamp) return "—";
  const d = new Date(timestamp * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${String(d.getFullYear()).slice(2)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function postKey(post) {
  return `${post.owner_id ?? `-${VK_GROUP_ID}`}_${post.id}`;
}

// КЛЮЧЕВОЙ ФИКС: vk-io (wall_post_new) кладёт фото в attach.payload,
// сырой API (wall.get / wall.getById) — в attach.photo. Понимаем оба формата.
function extractImagesFromPost(post) {
  const images = [];
  if (!post?.attachments) return images;

  for (const attach of post.attachments) {
    if (attach.type !== "photo") continue;

    const photo = attach.payload || attach.photo;
    if (photo?.sizes) {
      const url = getBestPhoto(photo);
      if (url) {
        images.push(url);
        console.log("🖼 Найдено фото");
      }
    }
  }
  return images;
}

// ========== ЧТЕНИЕ СТЕНЫ (СЕРВИСНЫЙ КЛЮЧ) ==========
async function fetchLastPosts(count = 3) {
  const response = await withRetry(
    async () =>
      await vkReader.api.wall.get({
        owner_id: `-${VK_GROUP_ID}`,
        count,
        filter: "owner",
      }),
    3,
    1000,
  );
  const items = (response.items || []).slice(0, count);
  return items.filter((p) => !p.is_pinned);
}

async function fetchPostById(ownerId, postId) {
  const response = await withRetry(
    async () =>
      await vkReader.api.wall.getById({
        posts: `${ownerId}_${postId}`,
      }),
    3,
    1000,
  );
  const items = Array.isArray(response) ? response : response.items || [];
  return items[0] || null;
}

// ========== ЗАГРУЗКА ОДНОЙ КАРТИНКИ В MAX ==========
async function uploadOneImage(url) {
  // Способ 1 (как в рабочей версии): загрузка по URL
  try {
    const img = await withRetry(() => bot.api.uploadImage({ url }), 2, 1000);
    return img.toJson();
  } catch (e) {
    console.log(
      `⚠️ Загрузка по URL не удалась (${e.message}), пробую через файл...`,
    );
  }

  // Способ 2 (фолбэк): скачиваем во временный файл и грузим оттуда
  let tmpPath = null;
  try {
    const response = await withRetry(
      async () => {
        const res = await fetch(url);
        if (!res.ok)
          throw new Error(`HTTP ${res.status} при скачивании ${url}`);
        return res;
      },
      2,
      1000,
    );
    const buffer = Buffer.from(await response.arrayBuffer());

    tmpPath = path.join(
      os.tmpdir(),
      `max_upload_${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`,
    );
    await fs.promises.writeFile(tmpPath, buffer);

    const img = await withRetry(
      () => bot.api.uploadImage({ source: tmpPath }),
      2,
      1000,
    );
    return img.toJson();
  } finally {
    if (tmpPath) {
      try {
        await fs.promises.unlink(tmpPath);
      } catch (e) {}
    }
  }
}

// ========== ОТПРАВКА В MAX ==========
async function sendToMax(text, images = [], post = null) {
  try {
    let fixedText = fixVKLinks(text);
    const attachments = [];
    let failedImages = 0;

    for (const url of images.slice(0, 10)) {
      try {
        const json = await uploadOneImage(url);
        attachments.push(json);
        console.log(`✅ Фото загружено`);
      } catch (e) {
        failedImages++;
        console.log(`⚠️ Не удалось загрузить фото: ${e.message}`);
      }
    }

    const hasVideoContent = post && hasVideo(post);
    const someImagesFailed = failedImages > 0;

    if (post && (hasVideoContent || someImagesFailed)) {
      const postLink = getVKPostLink(post);
      const note = hasVideoContent
        ? `\n\n🎬 В посте есть видео. Смотреть в VK: ${postLink}`
        : `\n\n📎 Часть вложений недоступна. Оригинал: ${postLink}`;
      fixedText += note;
      console.log(
        `🔗 Добавлена ссылка на пост в VK (видео: ${hasVideoContent}, ошибок фото: ${failedImages})`,
      );
    }

    // Если вообще нет контента — отправляем только ссылку
    if (!fixedText.trim() && attachments.length === 0) {
      if (post) {
        await withRetry(
          async () => {
            await bot.api.sendMessageToChat(
              MAX_CHAT_ID,
              `📎 Новый пост в VK: ${getVKPostLink(post)}`,
              { format: "markdown" },
            );
          },
          3,
          2000,
        );
        console.log(`✅ Отправлена ссылка на пост`);
        await notifyAdmin(`✅ Отправлена ссылка на пост (без медиа)`);
        return true;
      }
      return false;
    }

    // Отправляем сообщение
    await withRetry(
      async () => {
        await bot.api.sendMessageToChat(
          MAX_CHAT_ID,
          fixedText ||
            (attachments.length > 0 ? "📸 Новый пост" : "📝 Новый пост"),
          {
            attachments: attachments.length > 0 ? attachments : undefined,
            format: "markdown",
          },
        );
      },
      3,
      2000,
    );

    console.log(
      `✅ Пост отправлен в MAX (фото: ${attachments.length}, ошибок: ${failedImages})`,
    );
    await notifyAdmin(
      `✅ Пост успешно отправлен в MAX (фото: ${attachments.length})`,
    );
    return true;
  } catch (error) {
    console.error(`❌ Ошибка отправки в MAX: ${error.message}`);
    await notifyAdmin(`❌ Ошибка отправки в MAX: ${error.message}`, true);
    return false;
  }
}

// ========== УВЕДОМЛЕНИЕ АДМИНАМ (ВСЕМ) ==========
async function notifyAdmin(message, showRetryButton = false, keyboard = null) {
  const options = {};
  if (keyboard) options.attachments = [keyboard];
  else if (showRetryButton) options.attachments = [adminKeyboard];

  for (const adminId of ADMIN_IDS) {
    try {
      await withRetry(
        async () => await bot.api.sendMessageToUser(adminId, message, options),
        2,
        1000,
      );
    } catch (e) {
      console.error(`❌ Не удалось уведомить ${adminId}:`, e.message);
    }
  }
}

// ========== ОТВЕТ ВСЕМ АДМИНАМ С КНОПКАМИ ==========
async function replyToAllAdmins(message, keyboard = mainMenuKeyboard) {
  for (const adminId of ADMIN_IDS) {
    try {
      await withRetry(
        async () =>
          await bot.api.sendMessageToUser(adminId, message, {
            attachments: keyboard ? [keyboard] : undefined,
          }),
        2,
        1000,
      );
    } catch (e) {
      console.error(`❌ Не удалось ответить ${adminId}:`, e.message);
    }
  }
}

// ========== ПУБЛИКАЦИЯ ПОСТА ==========
async function publishPost(post, source = "auto") {
  if (!post) return false;

  const key = postKey(post);

  // NEW: защита от повторной публикации одного и того же поста
  // (кроме явного репоста и ручного выбора админом)
  const isManual = source === "repost" || source === "manual_pick";
  if (!isManual && processedKeys.has(key)) {
    console.log(`⏭ Пост ${key} уже был обработан, пропускаю`);
    return true;
  }

  const text = post.text || "";
  const images = extractImagesFromPost(post);
  const success = await sendToMax(text, images, post);

  if (success) {
    lastPost = post;
    lastPostError = null;
    lastHandledPostKey = key;
    rememberPostKey(key);
    saveState(); // NEW: состояние переживает рестарт
    console.log(`✅ Пост опубликован (${source}): ${key}`);
  } else {
    lastPostError = `Ошибка при отправке поста (${source})`;
  }
  return success;
}

// ========== РЕПОСТ ИЗ ПАМЯТИ ==========
async function repostLastPost() {
  if (!lastPost) {
    await notifyAdmin("❌ Нет сохраненного поста для репоста", true);
    return false;
  }
  console.log("\n🔄 Репост lastPost...");
  await notifyAdmin("🔄 Начинаю повторную публикацию...");
  const success = await publishPost(lastPost, "repost");
  if (success) await notifyAdmin("✅ Пост успешно переопубликован!");
  return success;
}

// ========== ПУБЛИКАЦИЯ КОНКРЕТНОГО ПОСТА ИЗ VK ==========
async function publishPostById(ownerId, postId) {
  let post;
  try {
    post = await fetchPostById(ownerId, postId);
  } catch (e) {
    await notifyAdmin(`❌ Не удалось получить пост из VK: ${e.message}`, true);
    return false;
  }
  if (!post) {
    await notifyAdmin(`❌ Пост ${ownerId}_${postId} не найден в VK`, true);
    return false;
  }
  const success = await publishPost(post, "manual_pick");
  if (success) await notifyAdmin("✅ Пост опубликован!");
  return success;
}

// ========== ЭКРАН ВЫБОРА ПОСТА ==========
async function showPostPicker(ctx) {
  let posts;
  try {
    posts = await fetchLastPosts(5);
  } catch (e) {
    console.error("❌ Не удалось получить посты из VK:", e.message);
    await ctx.reply(`❌ Не удалось получить посты из VK:\n${e.message}`, {
      attachments: [mainMenuKeyboard],
    });
    return;
  }

  if (!posts.length) {
    await ctx.reply("В группе пока нет постов.", {
      attachments: [mainMenuKeyboard],
    });
    return;
  }

  const rows = posts.map((p, idx) => {
    const date = formatDate(p.date);
    const label = `📄 #${idx + 1} · ${date} · ${previewText(p.text, 40)}`.slice(
      0,
      60,
    );
    return [Keyboard.button.callback(label, `pick_post:${p.owner_id}_${p.id}`)];
  });
  rows.push([Keyboard.button.callback("❌ Отмена", "cancel_pick")]);

  await ctx.reply("📥 Выберите пост для публикации в MAX (последние 5):", {
    attachments: [Keyboard.inlineKeyboard(rows)],
  });
}

// ========== FALLBACK-ПОЛЛЕР ==========
// NEW: теперь обрабатывает ВСЕ пропущенные посты (раньше — только один),
// идя от самых свежих к более старым, пока не встретит уже обработанный.
async function fallbackCheck() {
  try {
    const posts = await fetchLastPosts(FALLBACK_COUNT);
    if (!posts.length) return;

    for (const p of posts) {
      const key = postKey(p);

      if (processedKeys.has(key)) continue;

      // дошли до уже обработанного поста — новее него всё обработали
      if (key === lastHandledPostKey) break;

      console.log(`🛟 Fallback обнаружил пост ${key}, публикую...`);
      await notifyAdmin(`🛟 Fallback: обнаружен пост ${key}`);

      const hasContent =
        (p.text && p.text.trim()) ||
        extractImagesFromPost(p).length > 0 ||
        hasVideo(p);

      if (!hasContent) {
        console.log(`⏭ Fallback: пропущен пустой пост`);
        lastHandledPostKey = key;
        rememberPostKey(key);
        saveState();
        continue;
      }

      await publishPost(p, "fallback");
    }
  } catch (e) {
    console.error("❌ Ошибка в fallback-поллере:", e.message);
  }
}

function startFallbackPoller() {
  if (fallbackTimer) clearInterval(fallbackTimer);
  fallbackTimer = setInterval(fallbackCheck, FALLBACK_INTERVAL_MS);
  console.log(
    `🛟 Fallback-поллер запущен (каждые ${FALLBACK_INTERVAL_MS / 1000}с)`,
  );
}

// ========== WATCHDOG ДЛЯ VK-ПОЛЛИНГА ==========
// NEW: если long polling VK умер и не поднялся сам — перезапускаем его.
// Посты могут приходить редко, поэтому проверяем именно флаг запущенности,
// а не «давность последних событий».
async function startWatchdog() {
  if (watchdogTimer) clearInterval(watchdogTimer);
  watchdogTimer = setInterval(async () => {
    try {
      if (!vk.updates.isStarted) {
        console.log("⚠️ Watchdog: VK polling не запущен, перезапускаю...");
        await withRetry(() => vk.updates.startPolling(), 2, 2000);
        console.log("✅ Watchdog: VK polling восстановлен");
        await notifyAdmin("♻️ VK polling был перезапущен watchdog'ом");
      }
    } catch (e) {
      console.error("❌ Watchdog не смог перезапустить polling:", e.message);
    }
  }, WATCHDOG_INTERVAL_MS);
  console.log(
    `🐕 Watchdog запущен (каждые ${WATCHDOG_INTERVAL_MS / 60000} мин)`,
  );
}

// NEW: перехват ошибок VK polling — vk-io сам делает реконнекты,
// но иногда polling умирает окончательно; логируем и даём команде
// восстановления среагировать
vk.updates.on("polling_error", (error) => {
  console.error("❌ VK polling_error:", error.message);
});

// ========== ОБРАБОТЧИК НОВЫХ ПОСТОВ VK ==========
vk.updates.on("wall_post_new", async (ctx) => {
  try {
    const post = ctx.wall;
    console.log(`\n📥 wall_post_new: ${postKey(post)}`);

    const key = postKey(post);

    const hasContent =
      (post.text && post.text.trim()) ||
      extractImagesFromPost(post).length > 0 ||
      hasVideo(post);

    if (!hasContent) {
      console.log(`⏭ Пропущен пустой пост`);
      lastHandledPostKey = key;
      rememberPostKey(key);
      saveState();
      return;
    }
    await publishPost(post, "wall_post_new");
  } catch (error) {
    console.error("❌ Ошибка в wall_post_new:", error.message);
    await notifyAdmin(`❌ Ошибка обработки поста: ${error.message}`, true);
  }
});

// ========== ОБРАБОТЧИК СООБЩЕНИЙ ОТ АДМИНОВ ==========
bot.on("message_created", async (ctx) => {
  try {
    const messageText = ctx.message?.body?.text || "";
    const userId = ctx.message.sender.user_id;

    if (!isAdmin(userId)) return;

    console.log(`📩 Сообщение от админа ${userId}: "${messageText}"`);

    if (messageText === "/repost" || messageText === "🔄 Попробовать еще раз") {
      await repostLastPost();
      return;
    }
    if (messageText === "/pick" || messageText === "📥 Последние посты из VK") {
      await showPostPicker(ctx);
      return;
    }
    if (messageText === "/status" || messageText === "📊 Статус бота") {
      const status = lastPost
        ? `✅ lastPost: ${postKey(lastPost)} от ${formatDate(lastPost.date)}`
        : "❌ Нет сохраненных постов";
      await bot.api.sendMessageToUser(
        userId,
        `📊 Статус:\n${status}\nПоследний обработанный: ${lastHandledPostKey || "—"}\nОшибок: ${lastPostError || "нет"}\nЗдоровье: ${isBotHealthy ? "✅" : "❌"}`,
        { attachments: [mainMenuKeyboard] },
      );
      return;
    }

    // Любое другое сообщение — подсказка с кнопками
    await bot.api.sendMessageToUser(
      userId,
      "Выберите действие кнопкой ниже:\n" +
        "• 🔄 Попробовать еще раз — переопубликовать lastPost\n" +
        "• 📥 Последние посты из VK — выбрать из 5 последних\n" +
        "• 📊 Статус бота — состояние",
      { attachments: [mainMenuKeyboard] },
    );
  } catch (error) {
    console.error("❌ Ошибка в message_created:", error.message);
  }
});

// ========== CALLBACK-КНОПКИ ==========
bot.action("retry_last_post", async (ctx) => {
  try {
    const userId = ctx.callback.user.user_id;
    if (!isAdmin(userId)) return await ctx.reply("❌ Нет доступа");
    await ctx.reply("🔄 Пробую переопубликовать lastPost...");
    await repostLastPost();
  } catch (e) {
    console.error("❌ callback retry:", e.message);
  }
});

bot.action("pick_last_posts", async (ctx) => {
  try {
    const userId = ctx.callback.user.user_id;
    if (!isAdmin(userId)) return await ctx.reply("❌ Нет доступа");
    await showPostPicker(ctx);
  } catch (e) {
    console.error("❌ callback pick_last_posts:", e.message);
  }
});

bot.action("cancel_pick", async (ctx) => {
  try {
    const userId = ctx.callback.user.user_id;
    if (!isAdmin(userId)) return await ctx.reply("❌ Нет доступа");
    await ctx.reply("Отменено.", { attachments: [mainMenuKeyboard] });
  } catch (e) {
    console.error("❌ callback cancel_pick:", e.message);
  }
});

bot.action(/^pick_post:(-?\d+)_(\d+)$/, async (ctx) => {
  try {
    const userId = ctx.callback.user.user_id;
    if (!isAdmin(userId)) return await ctx.reply("❌ Нет доступа");

    let ownerId, postId;
    const fromMatch = ctx.match;
    if (Array.isArray(fromMatch) && fromMatch.length >= 3) {
      ownerId = fromMatch[1];
      postId = fromMatch[2];
    } else if (typeof ctx.callback?.payload === "string") {
      const m = ctx.callback.payload.match(/^pick_post:(-?\d+)_(\d+)$/);
      if (m) {
        ownerId = m[1];
        postId = m[2];
      }
    }
    if (!ownerId || !postId) {
      return await ctx.reply("❌ Не удалось разобрать выбор поста.");
    }
    await ctx.reply(`📥 Публикую пост ${ownerId}_${postId}...`);
    await publishPostById(ownerId, postId);
  } catch (e) {
    console.error("❌ callback pick_post:", e.message);
  }
});

bot.action("bot_status", async (ctx) => {
  try {
    const userId = ctx.callback.user.user_id;
    if (!isAdmin(userId)) return await ctx.reply("❌ Нет доступа");

    const status = lastPost
      ? `✅ lastPost: ${postKey(lastPost)}`
      : "❌ Нет постов";
    await ctx.reply(
      `📊 Статус:\n${status}\nПоследний обработанный: ${lastHandledPostKey || "—"}\nОшибок: ${lastPostError || "нет"}\nЗдоровье: ${isBotHealthy ? "✅" : "❌"}`,
      { attachments: [mainMenuKeyboard] },
    );
  } catch (e) {
    console.error("❌ callback bot_status:", e.message);
  }
});

// ========== ЗАПУСК ==========
async function startBotWithRecovery() {
  try {
    console.log("🚀 Запуск...");

    loadState(); // NEW: восстанавливаем последнее обработанное состояние

    await vk.updates.startPolling();
    console.log("✅ VK polling запущен");
    await bot.start();
    console.log("✅ MAX бот запущен");

    isBotHealthy = true;
    reconnectAttempts = 0;

    // Если состояние не восстановилось из файла — берём верхний пост стены,
    // чтобы не репостить старый пост при первом запуске
    if (!lastHandledPostKey) {
      try {
        const top = await fetchLastPosts(1);
        if (top[0]) {
          lastHandledPostKey = postKey(top[0]);
          rememberPostKey(lastHandledPostKey);
          lastPost = top[0];
          saveState();
          console.log(`ℹ️ Стартовый lastHandledPostKey: ${lastHandledPostKey}`);
        }
      } catch (e) {
        console.log(
          `⚠️ Не удалось инициализировать lastHandledPostKey: ${e.message}`,
        );
      }
    }

    startFallbackPoller();
    startWatchdog(); // NEW

    await replyToAllAdmins(
      "🤖 Бот запущен!\n" +
        "• 🔄 Попробовать еще раз — lastPost\n" +
        "• 📥 Последние посты из VK — выбор из 5\n" +
        "• 📊 Статус бота — состояние",
    );
    console.log("✅ Готово\n");
  } catch (error) {
    console.error("❌ Ошибка запуска:", error.message);
    await handleBotCrash(error);
  }
}

// ========== ОБРАБОТКА КРАША ==========
async function handleBotCrash(error) {
  console.error("💥 Бот упал:", error.message);
  isBotHealthy = false;

  if (fallbackTimer) {
    clearInterval(fallbackTimer);
    fallbackTimer = null;
  }
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }

  try {
    await notifyAdmin(`⚠️ Бот упал: ${error.message}. Перезапуск...`);
  } catch (e) {}

  reconnectAttempts++;
  if (reconnectAttempts <= MAX_RECONNECT_ATTEMPTS) {
    const delay = 5000 * Math.pow(2, reconnectAttempts - 1);
    console.log(
      `⏳ Перезапуск через ${delay / 1000}с (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`,
    );
    setTimeout(async () => {
      try {
        try {
          await bot.stop();
        } catch (e) {}
        try {
          await vk.updates.stopPolling();
        } catch (e) {}
        await startBotWithRecovery();
      } catch (error) {
        await handleBotCrash(error);
      }
    }, delay);
  } else {
    await notifyAdmin(
      `❌ Бот остановлен. Лимит перезапусков (${MAX_RECONNECT_ATTEMPTS}). Требуется ручной запуск.`,
      true,
    );
    process.exit(1);
  }
}

// ========== ПЕРЕХВАТ ОШИБОК MAX-ПОЛЛИНГА ==========
const originalBotStart = bot.start;
bot.start = async function () {
  try {
    await originalBotStart.call(this);
  } catch (error) {
    console.error("❌ Ошибка polling MAX:", error.message);
    await handleBotCrash(error);
  }
};

// ========== СТАРТ + СИГНАЛЫ ==========
startBotWithRecovery();

process.on("SIGINT", async () => {
  console.log("\n👋 Остановка...");
  if (fallbackTimer) clearInterval(fallbackTimer);
  if (watchdogTimer) clearInterval(watchdogTimer);
  try {
    await bot.stop();
    await vk.updates.stopPolling();
  } catch (e) {}
  process.exit(0);
});

process.on("uncaughtException", async (error) => {
  console.error("💥 uncaughtException:", error);
  await handleBotCrash(error);
});

process.on("unhandledRejection", async (reason) => {
  console.error("💥 unhandledRejection:", reason);
  await handleBotCrash(reason);
});
