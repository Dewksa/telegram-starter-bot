// Telegram Direct Video Downloader Bot (YouTube, Instagram, TikTok, Facebook, X/Twitter)
const TelegramBot = require('node-telegram-bot-api');
const { execFile, execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');

const token = (process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '').trim();
if (!token) {
  console.error('Error: BOT_TOKEN (or TELEGRAM_BOT_TOKEN) is missing!');
  process.exit(1);
}

const IS_WINDOWS = process.platform === 'win32';
const YTDLP_FILENAME = IS_WINDOWS ? 'yt-dlp.exe' : 'yt-dlp';
const YTDLP_LOCAL_PATH = path.join(__dirname, YTDLP_FILENAME);
const YTDLP_RELEASE_URL = IS_WINDOWS
  ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
  : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';

const DOWNLOADS_DIR = path.join(os.tmpdir(), 'telegram-video-bot-downloads');
const DEFAULT_COOKIES_PATH = path.join(__dirname, 'cookies.txt');
const RUNTIME_COOKIES_PATH = path.join(os.tmpdir(), 'telegram-video-bot-cookies.txt');

const MAX_TELEGRAM_MB = 50;
const MAX_TELEGRAM_BYTES = MAX_TELEGRAM_MB * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const DIRECT_URL_TIMEOUT_MS = 45_000;
const MAX_REDIRECTS = 5;
const DIVIDER = '━━━━━━━━━━━━━━━━━━━━━━';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SUPPORTED_HOSTS = [
  'tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com', 'm.tiktok.com',
  'instagram.com', 'www.instagram.com', 'instagr.am',
  'youtube.com', 'www.youtube.com', 'youtu.be', 'm.youtube.com', 'music.youtube.com',
  'facebook.com', 'www.facebook.com', 'fb.watch', 'm.facebook.com', 'web.facebook.com',
  'x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.x.com', 'mobile.twitter.com'
];

const activeDownloads = new Set();
let ytdlpReadyPromise = null;
let cachedYtdlpBin = null;
let cachedCookiesContent = null;
const HAS_FFMPEG = detectBinary('ffmpeg');

function detectBinary(cmd) {
  try {
    execFileSync(cmd, ['-version'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function ensureDownloadsDir() {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

function cleanupStaleDownloads() {
  ensureDownloadsDir();
  try {
    for (const file of fs.readdirSync(DOWNLOADS_DIR)) {
      fs.rmSync(path.join(DOWNLOADS_DIR, file), { force: true, recursive: true });
    }
  } catch (err) {
    console.warn('Warning: failed to clean stale downloads:', err.message);
  }
}

function isSupportedUrl(parsedUrl) {
  if (!parsedUrl || !['http:', 'https:'].includes(parsedUrl.protocol)) return false;
  const host = parsedUrl.hostname.toLowerCase();
  return SUPPORTED_HOSTS.some((domain) => host === domain || host.endsWith('.' + domain));
}

function extractSupportedUrl(text) {
  if (!text || typeof text !== 'string') return null;
  const matches = text.match(/https?:\/\/[^\s<>()]+/gi);
  if (!matches) return null;

  for (const raw of matches) {
    const cleaned = raw.replace(/[.,!?;:'")\]}]+$/, '');
    try {
      const parsed = new URL(cleaned);
      if (isSupportedUrl(parsed)) {
        return parsed.toString();
      }
    } catch {
      // Ignore malformed URL candidates
    }
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveCookiesFile() {
  const envContent = process.env.COOKIES_CONTENT ? process.env.COOKIES_CONTENT.trim() : '';
  if (envContent.length > 0) {
    if (cachedCookiesContent !== envContent || !fs.existsSync(RUNTIME_COOKIES_PATH)) {
      fs.writeFileSync(RUNTIME_COOKIES_PATH, envContent + '\n', { encoding: 'utf8', mode: 0o600 });
      cachedCookiesContent = envContent;
    }
    return RUNTIME_COOKIES_PATH;
  }

  if (process.env.COOKIES_FILE && fs.existsSync(process.env.COOKIES_FILE)) {
    return process.env.COOKIES_FILE;
  }

  if (fs.existsSync(DEFAULT_COOKIES_PATH) && fs.statSync(DEFAULT_COOKIES_PATH).size > 0) {
    return DEFAULT_COOKIES_PATH;
  }

  return null;
}

function downloadOnce(url, destPath, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft < 0) {
      return reject(new Error('Too many HTTP redirects while downloading yt-dlp.'));
    }

    const tmpFile = `${destPath}.part_${Date.now()}`;
    const stream = fs.createWriteStream(tmpFile);
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      fs.rmSync(tmpFile, { force: true });
      reject(err);
    };

    const req = https.get(
      url,
      {
        headers: { 'User-Agent': USER_AGENT },
        timeout: 30_000
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          stream.destroy();
          fs.rmSync(tmpFile, { force: true });
          const nextUrl = new URL(res.headers.location, url).toString();
          settled = true;
          return resolve(downloadOnce(nextUrl, destPath, redirectsLeft - 1));
        }

        if (res.statusCode !== 200) {
          res.resume();
          return fail(new Error(`HTTP ${res.statusCode} while downloading yt-dlp`));
        }

        res.pipe(stream);

        stream.on('finish', () => {
          stream.close(() => {
            if (settled) return;
            try {
              const size = fs.statSync(tmpFile).size;
              if (size < 1_000_000) {
                return fail(new Error(`Downloaded yt-dlp binary is unexpectedly small (${size} bytes)`));
              }
              fs.renameSync(tmpFile, destPath);
              if (!IS_WINDOWS) {
                fs.chmodSync(destPath, 0o755);
              }
              settled = true;
              resolve(destPath);
            } catch (err) {
              fail(err);
            }
          });
        });

        stream.on('error', fail);
        res.on('error', fail);
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Timed out while downloading yt-dlp'));
    });
    req.on('error', fail);
  });
}

async function ensureYtdlp() {
  if (cachedYtdlpBin) return cachedYtdlpBin;

  if (ytdlpReadyPromise) return ytdlpReadyPromise;

  ytdlpReadyPromise = (async () => {
    if (fs.existsSync(YTDLP_LOCAL_PATH) && fs.statSync(YTDLP_LOCAL_PATH).size >= 1_000_000) {
      if (!IS_WINDOWS) {
        try {
          fs.chmodSync(YTDLP_LOCAL_PATH, 0o755);
        } catch {
          // Ignore chmod error if already executable
        }
      }
      cachedYtdlpBin = YTDLP_LOCAL_PATH;
      return cachedYtdlpBin;
    }

    if (detectBinary('yt-dlp')) {
      cachedYtdlpBin = 'yt-dlp';
      return cachedYtdlpBin;
    }

    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        console.log(`Downloading yt-dlp (attempt ${attempt}/3)...`);
        await downloadOnce(YTDLP_RELEASE_URL, YTDLP_LOCAL_PATH);
        cachedYtdlpBin = YTDLP_LOCAL_PATH;
        console.log('yt-dlp is ready.');
        return cachedYtdlpBin;
      } catch (err) {
        lastErr = err;
        console.warn(`yt-dlp download attempt ${attempt} failed:`, err.message);
        if (attempt < 3) await sleep(1500 * attempt);
      }
    }

    throw lastErr || new Error('Failed to install yt-dlp');
  })();

  try {
    return await ytdlpReadyPromise;
  } finally {
    ytdlpReadyPromise = null;
  }
}

function execYtdlp(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

function buildFormatSelector(hasFfmpeg) {
  if (hasFfmpeg) {
    return (
      `bestvideo[filesize<=${MAX_TELEGRAM_MB - 2}M][ext=mp4]+bestaudio[ext=m4a]/` +
      `best[filesize<=${MAX_TELEGRAM_MB - 1}M][ext=mp4]/` +
      `best[filesize<=${MAX_TELEGRAM_MB - 1}M]/` +
      'best[ext=mp4]/best'
    );
  }
  return (
    `best[filesize<=${MAX_TELEGRAM_MB - 1}M][ext=mp4]/` +
    `best[filesize<=${MAX_TELEGRAM_MB - 1}M]/` +
    'best[ext=mp4]/best'
  );
}

function buildBaseArgs() {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--user-agent', USER_AGENT,
    '--socket-timeout', '20',
    '--retries', '2'
  ];

  const cookiesPath = resolveCookiesFile();
  if (cookiesPath) {
    args.push('--cookies', cookiesPath);
  }

  return args;
}

function findDownloadedFile(prefix) {
  ensureDownloadsDir();
  const files = fs
    .readdirSync(DOWNLOADS_DIR)
    .filter((name) => name.startsWith(prefix) && !name.endsWith('.part') && !name.endsWith('.ytdl'));

  if (files.length === 0) return null;

  files.sort((a, b) => {
    const sizeA = fs.statSync(path.join(DOWNLOADS_DIR, a)).size;
    const sizeB = fs.statSync(path.join(DOWNLOADS_DIR, b)).size;
    return sizeB - sizeA;
  });

  return path.join(DOWNLOADS_DIR, files[0]);
}

function cleanupPrefix(prefix) {
  try {
    if (!fs.existsSync(DOWNLOADS_DIR)) return;
    for (const file of fs.readdirSync(DOWNLOADS_DIR)) {
      if (file.startsWith(prefix)) {
        fs.rmSync(path.join(DOWNLOADS_DIR, file), { force: true });
      }
    }
  } catch (err) {
    console.warn('Cleanup error:', err.message);
  }
}

async function getDirectVideoUrl(bin, url) {
  const args = [
    ...buildBaseArgs(),
    '-f', 'best[ext=mp4]/best',
    '-g',
    url
  ];

  try {
    const { stdout } = await execYtdlp(bin, args, DIRECT_URL_TIMEOUT_MS);
    const firstUrl = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^https?:\/\//i.test(line));
    return firstUrl || null;
  } catch {
    return null;
  }
}

function isFileTooLargeError(err) {
  const combined = `${err?.stderr || ''}\n${err?.stdout || ''}\n${err?.message || ''}`.toLowerCase();
  return (
    combined.includes('file is larger than max-filesize') ||
    combined.includes('larger than max-filesize') ||
    combined.includes('max-filesize')
  );
}

function formatFailureReason(err) {
  const raw = `${err?.stderr || ''}\n${err?.message || ''}`.toLowerCase();

  if (err?.killed || raw.includes('etimedout') || raw.includes('timed out')) {
    return 'انتهت مهلة التحميل. حاول مرة أخرى بعد قليل أو جرّب فيديو أقصر.';
  }
  if (isFileTooLargeError(err)) {
    return `حجم الفيديو يتجاوز حد تيليجرام المسموح به (${MAX_TELEGRAM_MB} ميجابايت).`;
  }
  if (
    raw.includes('sign in') ||
    raw.includes('login required') ||
    raw.includes('cookies') ||
    raw.includes('confirm you’re not a bot') ||
    raw.includes("confirm you're not a bot") ||
    raw.includes('age-restricted')
  ) {
    return 'المنصة تطلب تسجيل دخول أو ملف كوكيز (cookies.txt) لتحميل هذا الفيديو.';
  }
  if (
    raw.includes('private video') ||
    raw.includes('video unavailable') ||
    raw.includes('not available') ||
    raw.includes('removed') ||
    raw.includes('404')
  ) {
    return 'الفيديو غير متاح أو خاص أو تم حذفه.';
  }
  if (raw.includes('unsupported url')) {
    return 'هذا الرابط غير مدعوم أو لا يحتوي على فيديو قابل للتحميل.';
  }
  if (raw.includes('ffmpeg') && raw.includes('not found')) {
    return 'يلزم تثبيت ffmpeg على السيرفر لدمج جودة هذا الفيديو.';
  }

  return 'تعذّر تحميل الفيديو حاليًا. تأكد أن الرابط عام وصالح وحاول مرة أخرى.';
}

async function safeDeleteMessage(botInstance, chatId, messageId) {
  if (!messageId) return;
  try {
    await botInstance.deleteMessage(chatId, messageId);
  } catch {
    // Ignore if already deleted or lacking permission
  }
}

async function safeEditMessage(botInstance, chatId, messageId, text) {
  if (!messageId) return;
  try {
    await botInstance.editMessageText(text, { chat_id: chatId, message_id: messageId });
  } catch {
    // Ignore message-not-modified or deleted message errors
  }
}

function startOptionalHealthServer() {
  const port = Number(process.env.PORT);
  if (!port || Number.isNaN(port)) return null;

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('OK');
  });

  server.on('error', (err) => {
    console.warn(`Health server not started on port ${port}: ${err.message}`);
  });

  server.listen(port, () => {
    console.log(`Health server listening on port ${port}`);
  });

  return server;
}

function createWelcomeMessage() {
  return [
    'أهلًا بك في بوت تحميل الفيديوهات المباشر 🎬',
    DIVIDER,
    'أرسل لي أي رابط فيديو عام من المنصات التالية وسأحمّله لك مباشرة:',
    '• يوتيوب (YouTube / Shorts)',
    '• تيك توك (TikTok)',
    '• إنستغرام (Instagram Reels / Posts)',
    '• فيسبوك (Facebook / fb.watch)',
    '• إكس / تويتر (X / Twitter)',
    DIVIDER,
    `ملاحظة: الحد الأقصى للإرسال المباشر عبر تيليجرام هو ${MAX_TELEGRAM_MB} ميجابايت، وإذا كان الفيديو أكبر سأرسل لك رابط التحميل المباشر.`
  ].join('\n');
}

function startBot() {
  cleanupStaleDownloads();
  const healthServer = startOptionalHealthServer();

  const bot = new TelegramBot(token, {
    polling: {
      interval: 300,
      params: { timeout: 30 }
    }
  });

  bot.on('polling_error', (err) => {
    console.error('Polling error:', err.code || '', err.message);
  });

  bot.onText(/^\/(start|help)(?:@\w+)?$/i, async (msg) => {
    await bot.sendMessage(msg.chat.id, createWelcomeMessage());
  });

  bot.on('message', async (msg) => {
    const chatId = msg.chat.id;
    const text = (msg.text || msg.caption || '').trim();

    if (!text || text.startsWith('/')) return;

    const url = extractSupportedUrl(text);
    if (!url) {
      await bot.sendMessage(
        chatId,
        'أرسل رابط فيديو صالح من يوتيوب، تيك توك، إنستغرام، فيسبوك، أو إكس (تويتر).'
      );
      return;
    }

    if (activeDownloads.has(chatId)) {
      await bot.sendMessage(chatId, '⏳ لديك تحميل قيد التنفيذ حاليًا، انتظر حتى ينتهي ثم أرسل الرابط التالي.');
      return;
    }

    activeDownloads.add(chatId);
    const prefix = `vid_${chatId}_${Date.now()}_`;
    const outputTemplate = path.join(DOWNLOADS_DIR, `${prefix}%(id)s.%(ext)s`);
    let statusMsg = null;

    try {
      statusMsg = await bot.sendMessage(chatId, '⏳ جاري تجهيز الفيديو وتحميله...');
      const bin = await ensureYtdlp();
      ensureDownloadsDir();

      const downloadArgs = [
        ...buildBaseArgs(),
        '-f', buildFormatSelector(HAS_FFMPEG),
        '--max-filesize', `${MAX_TELEGRAM_MB}M`,
        '-o', outputTemplate
      ];

      if (HAS_FFMPEG) {
        downloadArgs.push('--merge-output-format', 'mp4');
      }

      downloadArgs.push(url);

      let tooLarge = false;
      try {
        await execYtdlp(bin, downloadArgs, DOWNLOAD_TIMEOUT_MS);
      } catch (err) {
        if (isFileTooLargeError(err)) {
          tooLarge = true;
        } else {
          throw err;
        }
      }

      const downloadedFile = tooLarge ? null : findDownloadedFile(prefix);

      if (!downloadedFile) {
        const directUrl = await getDirectVideoUrl(bin, url);
        if (directUrl) {
          await safeEditMessage(
            bot,
            chatId,
            statusMsg.message_id,
            `📦 حجم الفيديو أكبر من ${MAX_TELEGRAM_MB} ميجابايت (حد تيليجرام).\nيمكنك تحميله مباشرة من الرابط التالي:\n${directUrl}`
          );
          return;
        }
        throw new Error(tooLarge ? 'File is larger than max-filesize' : 'No output file generated');
      }

      const fileSize = fs.statSync(downloadedFile).size;
      if (fileSize > MAX_TELEGRAM_BYTES) {
        const directUrl = await getDirectVideoUrl(bin, url);
        if (directUrl) {
          await safeEditMessage(
            bot,
            chatId,
            statusMsg.message_id,
            `📦 حجم الفيديو (${(fileSize / (1024 * 1024)).toFixed(1)} ميجابايت) أكبر من حد تيليجرام (${MAX_TELEGRAM_MB} ميجابايت).\nرابط التحميل المباشر:\n${directUrl}`
          );
          return;
        }
        throw new Error('File is larger than max-filesize');
      }

      await safeEditMessage(bot, chatId, statusMsg.message_id, '📤 جاري رفع الفيديو إلى تيليجرام...');
      await bot.sendChatAction(chatId, 'upload_video').catch(() => {});

      await bot.sendVideo(
        chatId,
        fs.createReadStream(downloadedFile),
        {
          supports_streaming: true,
          caption: '✅ تم التحميل بنجاح'
        },
        {
          filename: path.basename(downloadedFile),
          contentType: 'video/mp4'
        }
      );

      await safeDeleteMessage(bot, chatId, statusMsg.message_id);
    } catch (err) {
      console.error('Download failed:', err.stderr || err.message);
      const reason = formatFailureReason(err);
      if (statusMsg) {
        await safeEditMessage(bot, chatId, statusMsg.message_id, `❌ ${reason}`);
      } else {
        await bot.sendMessage(chatId, `❌ ${reason}`);
      }
    } finally {
      cleanupPrefix(prefix);
      activeDownloads.delete(chatId);
    }
  });

  ensureYtdlp().catch((err) => {
    console.warn('Initial yt-dlp preparation warning:', err.message);
  });

  const shutdown = async (signal) => {
    console.log(`Received ${signal}, shutting down...`);
    try {
      await bot.stopPolling();
    } catch {
      // Ignore polling shutdown errors
    }
    if (healthServer) {
      healthServer.close();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  console.log(`Bot started (ffmpeg: ${HAS_FFMPEG ? 'available' : 'not found'}).`);
}

if (require.main === module) {
  startBot();
}

module.exports = {
  isSupportedUrl,
  extractSupportedUrl,
  buildFormatSelector,
  formatFailureReason,
  isFileTooLargeError
};
