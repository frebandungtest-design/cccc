// ====== ENV & DEPS ======
const dotenv = require('dotenv').config();
const { Telegraf, Markup, session } = require('telegraf');
const axios = require('axios');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');
const moment = require('moment-timezone');
const crypto = require('crypto');
const { URLSearchParams } = require('url');

// ====== CONFIG ======
const BOT_TOKEN = process.env.BOT_TOKEN;
const API_KEY = process.env.API_KEY;
const OWNER_ID = process.env.OWNER_ID;
const TIMEZONE = 'Asia/Jakarta';
const MIN_DEPOSIT = 2000;
const MAX_DEPOSIT = 20000000;
const MIN_WITHDRAWAL = 10000;
const MAX_WITHDRAWAL = 50000000;
const TAX_PERCENTAGE = 1.4; // 1.4%
const TAX_FIXED = 275; // Fixed tax Rp 275
const WITHDRAWAL_FEE = 2000; // Biaya penarikan

if (!BOT_TOKEN) {
  console.error('❌ Missing BOT_TOKEN in .env');
  process.exit(1);
}

// ====== BOT & STATE ======
const bot = new Telegraf(BOT_TOKEN);

// Add session middleware
bot.use(session({
  defaultSession: () => ({
    messages: [],       // simpan semua message id
    activeDeposit: null,
    withdrawalState: null
  })
}));

const userDatabase = new Map(); // userId -> { id, firstName, lastName, username, balance, registerDate, lastActivity, activeDeposit }
const depositWatchers = new Map(); // depositId

// ====== UTILS ======
const time = (date = new Date()) => date
  .toLocaleString('id-ID', {
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', year: 'numeric',
    timeZone: 'Asia/Jakarta', hour12: false,
  })
  .replace(/\//g, '-');

const formatWIB = time;

// Format currency to Rupiah
const formatRupiah = (amount) => {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0
  }).format(amount);
};

// Calculate tax and final amount
const calculateDepositAmounts = (requestedAmount) => {
  const taxAmount = Math.ceil((requestedAmount * TAX_PERCENTAGE / 100) + TAX_FIXED);
  const totalToPay = requestedAmount + taxAmount;
  return {
    requestedAmount,
    taxAmount,
    totalToPay,
    finalBalance: requestedAmount // User gets what they requested, tax is added on top
  };
};

const logActivity = (ctx, action, details = '') => {
  const timestamp = time();
  const user = ctx.from || {};
  const chat = ctx.chat || {};
  const botUsername = ctx.botInfo?.username || 'FreBandungBot';

  console.log('\n' + '='.repeat(80));
  console.log(`📊 ${botUsername} ACTIVITY LOG`);
  console.log('='.repeat(80));
  console.log(`🕐 Time: ${timestamp}`);
  console.log(`👤 User: ${user.first_name || 'Unknown'} ${user.last_name || ''} (@${user.username || 'no_username'})`);
  console.log(`🆔 User ID: ${user.id}`);
  console.log(`💬 Chat ID: ${chat.id} (${chat.type})`);
  console.log(`🎯 Action: ${action}`);
  if (details) console.log(`📝 Details: ${details}`);
  console.log(`🤖 Bot: @${botUsername}`);
  console.log('='.repeat(80) + '\n');
};

const registerUser = (ctx) => {
  const userId = ctx.from.id;
  const currentDate = formatWIB();

  if (!userDatabase.has(userId)) {
    userDatabase.set(userId, {
      id: userId,
      firstName: ctx.from.first_name || 'Unknown',
      lastName: ctx.from.last_name || '',
      username: ctx.from.username || 'Tidak ada username',
      balance: 0,
      registerDate: currentDate,
      lastActivity: currentDate,
      activeDeposit: null,
    });
    logActivity(ctx, 'USER_REGISTERED', `New user registered: ${ctx.from.first_name}`);
  } else {
    const user = userDatabase.get(userId);
    user.lastActivity = currentDate;
    // Update user info in case it changed
    user.firstName = ctx.from.first_name || user.firstName;
    user.lastName = ctx.from.last_name || user.lastName;
    user.username = ctx.from.username || user.username;
    userDatabase.set(userId, user);
  }
};

// ====== GLOBAL MIDDLEWARE LOGGING ======
bot.use(async (ctx, next) => {
  try {
    // Initialize session if not exists
    if (!ctx.session) {
      ctx.session = { 
        messages: [],
        activeDeposit: null,
        withdrawalState: null
      };
    }
    if (!ctx.session.messages) {
      ctx.session.messages = [];
    }

    if (ctx.message) {
      const messageType = ctx.message.text
        ? 'TEXT'
        : ctx.message.photo
        ? 'PHOTO'
        : ctx.message.document
        ? 'DOCUMENT'
        : ctx.message.sticker
        ? 'STICKER'
        : ctx.message.video
        ? 'VIDEO'
        : ctx.message.audio
        ? 'AUDIO'
        : ctx.message.voice
        ? 'VOICE'
        : 'OTHER';

      const messageContent = ctx.message.text || `[${messageType}]`;
      logActivity(ctx, `USER_${messageType}`, messageContent);
    } else if (ctx.callbackQuery) {
      logActivity(ctx, 'USER_CALLBACK', ctx.callbackQuery.data);
    }
  } catch (error) {
    console.error('Logging middleware error:', error);
  }
  
  return await next();
});

// ====== UI COMPONENTS ======
const backButton = Markup.inlineKeyboard([
  [Markup.button.callback('🔙 Kembali ke Menu Awal', 'back_btn')]
]);

const mainButtons = Markup.inlineKeyboard([
  [Markup.button.callback('ℹ️ Info Bot', 'infobot')],
  [Markup.button.callback('👤 Info User', 'infouser')],
  [Markup.button.callback('💳 Deposit', 'deposit_btn')],
  [Markup.button.callback('💸 Withdraw', 'withdraw_btn')],
]);

const depositAmountButtons = Markup.inlineKeyboard([
  [
    Markup.button.callback('💰 Rp 10.000', 'deposit_10000'),
    Markup.button.callback('💰 Rp 25.000', 'deposit_25000')
  ],
  [
    Markup.button.callback('💰 Rp 50.000', 'deposit_50000'),
    Markup.button.callback('💰 Rp 100.000', 'deposit_100000')
  ],
  [Markup.button.callback('✍️ Input Manual', 'deposit_manual')],
  [Markup.button.callback('🔙 Kembali', 'back_btn')]
]);

// ====== HELPER FUNCTIONS ======

/**
 * Safely delete a message without throwing errors
 */
async function safeDeleteMessage(ctx, chatId = null, messageId = null) {
  try {
    const targetChatId = chatId || ctx.chat?.id;
    const targetMessageId = messageId || ctx.callbackQuery?.message?.message_id || ctx.message?.message_id;
    
    if (!targetChatId || !targetMessageId) {
      console.log('❌ Missing chatId or messageId for deletion');
      return false;
    }
    
    await ctx.telegram.deleteMessage(targetChatId, targetMessageId);
    console.log(`✅ Message ${targetMessageId} deleted from chat ${targetChatId}`);
    return true;
    
  } catch (err) {
    const errorMsg = String(err?.description || err?.message || err);
    
    // Known non-critical errors
    const nonCriticalErrors = [
      'message to delete not found',
      'message can\'t be deleted',
      'message is not modified',
      'Bad Request: message to delete not found',
      'message to delete is too old',
      'MESSAGE_DELETE_FORBIDDEN'
    ];
    
    const isNonCritical = nonCriticalErrors.some(error => 
      errorMsg.toLowerCase().includes(error.toLowerCase())
    );
    
    if (isNonCritical) {
      console.log(`⚠️ Non-critical deletion error: ${errorMsg}`);
      return false;
    }
    
    console.error('❌ Critical safeDeleteMessage error:', errorMsg);
    return false;
  }
}

/**
 * Clear all tracked messages for the user
 */
async function clearUserMessages(ctx) {
  if (!ctx.session?.messages || ctx.session.messages.length === 0) {
    return;
  }

  console.log(`🧹 Clearing ${ctx.session.messages.length} messages...`);
  
  const deletePromises = ctx.session.messages.map(msgId => 
    safeDeleteMessage(ctx, ctx.chat.id, msgId)
  );
  
  await Promise.allSettled(deletePromises);
  ctx.session.messages = [];
}

/**
 * Send start menu with improved error handling
 */
async function sendStartMenu(ctx) {
  try {
    // Initialize session
    if (!ctx.session) {
      ctx.session = { 
        messages: [],
        activeDeposit: null,
        withdrawalState: null
      };
    }
    
    registerUser(ctx);
    logActivity(ctx, 'BOT_START', 'User started bot');

    const user = userDatabase.get(ctx.from.id);
    const username = user?.firstName || ctx.from?.first_name || 'Pengguna';
    const balance = formatRupiah(user?.balance || 0);
    
    const welcomeMessage = `🎉 *Selamat Datang, ${username}!*\n\n` +
      `🤖 *Bot FreBandung v2.5 Pro*\n` +
      `💰 *Saldo Anda: ${balance}*\n\n` +
      `Pilih menu yang Anda inginkan:`;

    // Try to send video first
    try {
      const sent = await ctx.replyWithVideo(
        { source: 'assets/welcomingbot-1.mp4' },
        {
          caption: welcomeMessage,
          parse_mode: 'Markdown',
          reply_markup: mainButtons.reply_markup,
          width: 1280,
          height: 720,
          duration: 20,
        }
      );
      
      ctx.session.messages.push(sent.message_id);
      logActivity(ctx, 'BOT_START_SUCCESS', 'Welcome video sent');
      
    } catch (videoError) {
      console.error('Video send failed:', videoError);
      logActivity(ctx, 'BOT_START_FALLBACK', 'Video failed, using text');

      const sent = await ctx.reply(welcomeMessage, {
        parse_mode: 'Markdown',
        reply_markup: mainButtons.reply_markup
      });
      
      ctx.session.messages.push(sent.message_id);
    }
    
  } catch (error) {
    console.error('❌ Critical start menu error:', error);
    logActivity(ctx, 'BOT_START_ERROR', error.message);
    
    // Emergency fallback
    try {
      await ctx.reply('❌ Terjadi kesalahan. Silakan coba lagi dengan /start');
    } catch (fallbackError) {
      console.error('❌ Emergency fallback failed:', fallbackError);
    }
  }
}

// ====== BOT COMMANDS ======

bot.start(async (ctx) => {
  await clearUserMessages(ctx);
  await sendStartMenu(ctx);
});

// ====== MENU ACTIONS ======

bot.action('infobot', async (ctx) => {
  try {
    await ctx.answerCbQuery('ℹ️ Memuat info bot...');
    await safeDeleteMessage(ctx);

    logActivity(ctx, 'MENU_INFOBOT', 'User accessed bot info');

    const infoMessage = `*📱 Info Bot FreBandung*\n\n` +
      `👨‍💻 *Owner:* @FreBandung\n` +
      `🔢 *Version:* FRB V2.5 Pro\n` +
      `⚡ *Status:* Online & Ready\n` +
      `🛠️ *Built with:* Node.js & Telegraf\n` +
      `📅 *Last Update:* ${new Date().toLocaleDateString('id-ID')}\n\n` +
      `💡 *Fitur Utama:*\n` +
      `• Deposit & Withdraw Otomatis\n` +
      `• Monitoring Real-time\n` +
      `• Keamanan Tingkat Tinggi\n` +
      `• Support 24/7\n\n` +
      `📞 *Support:* Hubungi @FreBandung`;

    const sent = await ctx.replyWithMarkdown(infoMessage, {
      reply_markup: backButton.reply_markup
    });
    
    ctx.session.messages.push(sent.message_id);
    logActivity(ctx, 'MENU_INFOBOT_SUCCESS', 'Bot info displayed');
    
  } catch (error) {
    console.error('❌ Info bot error:', error);
    logActivity(ctx, 'MENU_INFOBOT_ERROR', error.message);
    
    await ctx.answerCbQuery('❌ Gagal memuat info bot').catch(console.error);
    
    // Fallback message
    try {
      const sent = await ctx.reply('❌ Terjadi kesalahan saat memuat info bot. Silakan coba lagi.', {
        reply_markup: backButton.reply_markup
      });
      ctx.session.messages.push(sent.message_id);
    } catch (fallbackError) {
      console.error('❌ Info bot fallback failed:', fallbackError);
    }
  }
});

bot.action('infouser', async (ctx) => {
  try {
    await ctx.answerCbQuery('👤 Memuat info user...');
    await safeDeleteMessage(ctx);

    logActivity(ctx, 'MENU_INFOUSER', 'User accessed user info');

    const user = userDatabase.get(ctx.from.id) || {};
    const telegramUser = ctx.from;
    const balance = formatRupiah(user.balance || 0);
    
    // Determine user role
    let userRole = 'Member PPOB'; // Default role
    if (OWNER_ID && telegramUser.id.toString() === OWNER_ID.toString()) {
      userRole = 'Owner Bot';
    } else if (user.balance > 0) {
      userRole = 'Premium Member';
    }

    const userInfo = `*👤 Info User*\n\n` +
      `🆔 *User ID:* \`${telegramUser.id}\`\n` +
      `👤 *Nama:* ${telegramUser.first_name}${telegramUser.last_name ? ` ${telegramUser.last_name}` : ''}\n` +
      `📱 *Username:* ${telegramUser.username ? `@${telegramUser.username}` : 'Tidak ada'}\n` +
      `🌐 *Bahasa:* ${telegramUser.language_code || 'Tidak diketahui'}\n` +
      `📅 *Terdaftar:* ${user.registerDate || 'Tidak diketahui'}\n` +
      `🕐 *Aktivitas Terakhir:* ${user.lastActivity || 'Sekarang'}\n` +
      `💰 *Saldo:* ${balance}\n` +
      `⭐ *Status:* ${userRole}`;

    const sent = await ctx.replyWithMarkdown(userInfo, {
      reply_markup: backButton.reply_markup
    });
    
    ctx.session.messages.push(sent.message_id);
    logActivity(ctx, 'MENU_INFOUSER_SUCCESS', 'User info displayed');
    
  } catch (error) {
    console.error('❌ Info user error:', error);
    logActivity(ctx, 'MENU_INFOUSER_ERROR', error.message);
    
    await ctx.answerCbQuery('❌ Gagal memuat info user').catch(console.error);
    
    try {
      const sent = await ctx.reply('❌ Terjadi kesalahan saat memuat info user. Silakan coba lagi.', {
        reply_markup: backButton.reply_markup
      });
      ctx.session.messages.push(sent.message_id);
    } catch (fallbackError) {
      console.error('❌ Info user fallback failed:', fallbackError);
    }
  }
});

// ====== DEPOSIT ACTIONS ======
bot.action('deposit_btn', async (ctx) => {
  try {
    await ctx.answerCbQuery('💳 Memuat menu deposit...');
    await safeDeleteMessage(ctx);

    logActivity(ctx, 'MENU_DEPOSIT', 'User accessed deposit menu');

    const depositInfo = `*💳 Menu Deposit*\n\n` +
      `📊 *Informasi Deposit:*\n` +
      `• Minimal: ${formatRupiah(MIN_DEPOSIT)}\n` +
      `• Maksimal: ${formatRupiah(MAX_DEPOSIT)}\n` +
      `• Biaya Admin: ${TAX_PERCENTAGE}% + ${formatRupiah(TAX_FIXED)}\n\n` +
      `⚡ *Proses Otomatis & Instan*\n\n` +
      `Pilih nominal deposit:`;

    const sent = await ctx.replyWithMarkdown(depositInfo, {
      reply_markup: depositAmountButtons.reply_markup
    });
    
    ctx.session.messages.push(sent.message_id);
    logActivity(ctx, 'MENU_DEPOSIT_SUCCESS', 'Deposit menu displayed');
    
  } catch (error) {
    console.error('❌ Deposit menu error:', error);
    logActivity(ctx, 'MENU_DEPOSIT_ERROR', error.message);
    
    await ctx.answerCbQuery('❌ Gagal memuat menu deposit').catch(console.error);
    
    try {
      const sent = await ctx.reply('❌ Terjadi kesalahan saat memuat menu deposit. Silakan coba lagi.', {
        reply_markup: backButton.reply_markup
      });
      ctx.session.messages.push(sent.message_id);
    } catch (fallbackError) {
      console.error('❌ Deposit menu fallback failed:', fallbackError);
    }
  }
});

// Quick deposit amount handlers
const quickDepositAmounts = [10000, 25000, 50000, 100000];

quickDepositAmounts.forEach(amount => {
  bot.action(`deposit_${amount}`, async (ctx) => {
    try {
      await ctx.answerCbQuery(`💰 Memproses deposit ${formatRupiah(amount)}...`);
      await processDeposit(ctx, amount);
    } catch (error) {
      console.error(`❌ Quick deposit ${amount} error:`, error);
      await ctx.answerCbQuery('❌ Gagal memproses deposit').catch(console.error);
    }
  });
});

bot.action('deposit_manual', async (ctx) => {
  try {
    await ctx.answerCbQuery('✍️ Input manual dipilih...');
    await safeDeleteMessage(ctx);

    const manualInfo = `*✍️ Input Manual Deposit*\n\n` +
      `Silakan ketik nominal yang ingin Anda deposit.\n\n` +
      `📊 *Ketentuan:*\n` +
      `• Minimal: ${formatRupiah(MIN_DEPOSIT)}\n` +
      `• Maksimal: ${formatRupiah(MAX_DEPOSIT)}\n` +
      `• Hanya angka (tanpa titik/koma)\n\n` +
      `*Contoh:* \`50000\` untuk ${formatRupiah(50000)}`;

    const sent = await ctx.replyWithMarkdown(manualInfo, {
      reply_markup: backButton.reply_markup
    });
    
    ctx.session.messages.push(sent.message_id);
    ctx.session.waitingForDepositAmount = true;
    
    logActivity(ctx, 'DEPOSIT_MANUAL', 'User selected manual input');
    
  } catch (error) {
    console.error('❌ Manual deposit error:', error);
    await ctx.answerCbQuery('❌ Gagal memuat input manual').catch(console.error);
  }
});

async function processDeposit(ctx, amount) {
  try {
    await safeDeleteMessage(ctx);

    const amounts = calculateDepositAmounts(amount);
    
    const depositInfo = `*💳 Konfirmasi Deposit*\n\n` +
      `💰 *Nominal Deposit:* ${formatRupiah(amounts.requestedAmount)}\n` +
      `💸 *Biaya Admin:* ${formatRupiah(amounts.taxAmount)}\n` +
      `💳 *Total Bayar:* ${formatRupiah(amounts.totalToPay)}\n` +
      `✅ *Saldo Diterima:* ${formatRupiah(amounts.finalBalance)}\n\n` +
      `*Status:* Menunggu pembayaran...\n\n` +
      `⚠️ *Penting:* Fitur deposit sedang dalam pengembangan`;

    const confirmButtons = Markup.inlineKeyboard([
      [Markup.button.callback('✅ Lanjutkan', `confirm_deposit_${amount}`)],
      [Markup.button.callback('❌ Batal', 'back_btn')]
    ]);

    const sent = await ctx.replyWithMarkdown(depositInfo, {
      reply_markup: confirmButtons.reply_markup
    });
    
    ctx.session.messages.push(sent.message_id);
    logActivity(ctx, 'DEPOSIT_PROCESS', `Processing deposit: ${formatRupiah(amount)}`);
    
  } catch (error) {
    console.error('❌ Process deposit error:', error);
    throw error;
  }
}

// Handle manual deposit input
bot.on('text', async (ctx) => {
  try {
    if (ctx.session?.waitingForDepositAmount) {
      const input = ctx.message.text.trim();
      const amount = parseInt(input);
      
      // Delete user's input message
      await safeDeleteMessage(ctx, ctx.chat.id, ctx.message.message_id);
      
      if (isNaN(amount)) {
        const errorMsg = await ctx.reply('❌ Input tidak valid. Harap masukkan hanya angka.\n\nContoh: `50000`', {
          parse_mode: 'Markdown',
          reply_markup: backButton.reply_markup
        });
        ctx.session.messages.push(errorMsg.message_id);
        return;
      }
      
      if (amount < MIN_DEPOSIT || amount > MAX_DEPOSIT) {
        const errorMsg = await ctx.reply(`❌ Nominal deposit harus antara ${formatRupiah(MIN_DEPOSIT)} - ${formatRupiah(MAX_DEPOSIT)}`, {
          reply_markup: backButton.reply_markup
        });
        ctx.session.messages.push(errorMsg.message_id);
        return;
      }
      
      ctx.session.waitingForDepositAmount = false;
      await processDeposit(ctx, amount);
    }
  } catch (error) {
    console.error('❌ Text handler error:', error);
    ctx.session.waitingForDepositAmount = false;
  }
});

// Withdraw action (placeholder)
bot.action('withdraw_btn', async (ctx) => {
  try {
    await ctx.answerCbQuery('💸 Memuat menu withdraw...');
    await safeDeleteMessage(ctx);

    const user = userDatabase.get(ctx.from.id);
    const balance = user?.balance || 0;

    if (balance < MIN_WITHDRAWAL) {
      const insufficientMsg = `*💸 Withdraw*\n\n` +
        `❌ *Saldo Tidak Mencukupi*\n\n` +
        `💰 *Saldo Anda:* ${formatRupiah(balance)}\n` +
        `💸 *Minimal Withdraw:* ${formatRupiah(MIN_WITHDRAWAL)}\n\n` +
        `Silakan deposit terlebih dahulu untuk dapat melakukan withdraw.`;

      const sent = await ctx.replyWithMarkdown(insufficientMsg, {
        reply_markup: backButton.reply_markup
      });
      ctx.session.messages.push(sent.message_id);
      return;
    }

    const withdrawInfo = `*💸 Menu Withdraw*\n\n` +
      `💰 *Saldo Anda:* ${formatRupiah(balance)}\n` +
      `💸 *Minimal Withdraw:* ${formatRupiah(MIN_WITHDRAWAL)}\n` +
      `💸 *Maksimal Withdraw:* ${formatRupiah(MAX_WITHDRAWAL)}\n` +
      `💳 *Biaya Withdraw:* ${formatRupiah(WITHDRAWAL_FEE)}\n\n` +
      `⚠️ *Status:* Fitur withdraw sedang dalam pengembangan`;

    const sent = await ctx.replyWithMarkdown(withdrawInfo, {
      reply_markup: backButton.reply_markup
    });
    
    ctx.session.messages.push(sent.message_id);
    logActivity(ctx, 'MENU_WITHDRAW', 'User accessed withdraw menu');
    
  } catch (error) {
    console.error('❌ Withdraw error:', error);
    await ctx.answerCbQuery('❌ Gagal memuat menu withdraw').catch(console.error);
  }
});

// ====== BACK BUTTON ACTION ======
bot.action('back_btn', async (ctx) => {
  try {
    await ctx.answerCbQuery('🔙 Kembali ke menu awal...');
    
    // Reset any waiting states
    if (ctx.session) {
      ctx.session.waitingForDepositAmount = false;
      ctx.session.activeDeposit = null;
      ctx.session.withdrawalState = null;
    }
    
    // Clear all previous messages
    await clearUserMessages(ctx);
    
    // Send start menu
    await sendStartMenu(ctx);
    
    logActivity(ctx, 'MENU_BACK', 'User returned to main menu');
    
  } catch (error) {
    console.error('❌ Back button error:', error);
    logActivity(ctx, 'MENU_BACK_ERROR', error.message);
    
    // Emergency fallback
    try {
      await ctx.answerCbQuery('❌ Terjadi kesalahan');
      await ctx.reply('❌ Terjadi kesalahan. Gunakan /start untuk memulai ulang.');
    } catch (fallbackError) {
      console.error('❌ Back button fallback failed:', fallbackError);
    }
  }
});

// ====== API HELPER ======
const makeApiRequest = async (endpoint, data) => {
  const fullUrl = `https://atlantich2h.com${endpoint}`;

  console.log('\n' + '🔄'.repeat(50));
  console.log('🌐 API REQUEST DEBUG');
  console.log('🔄'.repeat(50));
  console.log(`📍 Endpoint: ${fullUrl}`);
  console.log(`📤 Method: POST`);
  console.log(`📦 Data:`, data);
  console.log(`🔑 API Key: ${data.api_key ? `${String(data.api_key).substring(0, 10)}...` : 'MISSING!'}`);
  console.log('🔄'.repeat(50));

  try {
    const response = await axios({
      method: 'POST',
      url: fullUrl,
      data: new URLSearchParams(Object.entries(data)),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      timeout: 20000,
      validateStatus: (status) => status < 500,
    });

    console.log('\n' + '✅'.repeat(50));
    console.log('📥 API RESPONSE DEBUG');
    console.log('✅'.repeat(50));
    console.log(`📊 Status: ${response.status} ${response.statusText}`);
    console.log(`📨 Headers:`, response.headers);
    console.log(`📋 Data:`, response.data);
    console.log('✅'.repeat(50) + '\n');

    return response.data;
  } catch (error) {
    console.log('\n' + '❌'.repeat(50));
    console.log('💥 API ERROR DEBUG');
    console.log('❌'.repeat(50));
    console.log(`🔥 Error Type: ${error.name}`);
    console.log(`💬 Error Message: ${error.message}`);
    console.log(`📍 Error Code: ${error.code || 'UNKNOWN'}`);
    if (error.response) {
      console.log(`📊 Response Status: ${error.response.status}`);
      console.log(`📊 Response Status Text: ${error.response.statusText}`);
      console.log(`📨 Response Headers:`, error.response.headers);
      console.log(`📋 Response Data:`, error.response.data);
    } else if (error.request) {
      console.log(`📤 Request Data:`, error.request);
      console.log(`🌐 No Response Received`);
    }
    console.log('❌'.repeat(50) + '\n');

    throw error;
  }
};

function startDepositWatcher(ctx, depositId, userId, finalBalanceAmount) {
  // Clear existing watcher if any
  clearDepositWatcher(depositId);
  
  const watcherInterval = setInterval(async () => {
    await checkDepositStatus(ctx, depositId, userId, finalBalanceAmount);
  }, 10000); // Check every 10 seconds

  depositWatchers.set(depositId, {
    interval: watcherInterval,
    userId: userId
  });
}

function clearDepositWatcher(depositId) {
  const watcher = depositWatchers.get(depositId);
  if (watcher) {
    clearInterval(watcher.interval);
    depositWatchers.delete(depositId);
  }
}

async function checkDepositStatus(ctx, depositId, userId, finalBalanceAmount) {
  try {
    const response = await makeApiRequest('/deposit/status', {
      api_key: API_KEY,
      id: depositId
    });

    if (response && response.status === true && response.data) {
      const status = response.data.status;
      const user = userDatabase.get(userId);
      
      if (!user || !user.activeDeposit || user.activeDeposit.id !== depositId) {
        console.log(`⚠️ No active deposit found for user ${userId}, deposit ${depositId}`);
        clearDepositWatcher(depositId);
        return;
      }
      
      console.log(`🔍 Deposit ${depositId} status: ${status}`);
      
      if (status === 'success') {
        clearDepositWatcher(depositId);
        
        // Delete QR message
        if (user.activeDeposit.qrMessageId) {
          const deleted = await safeDeleteMessage(ctx, userId, user.activeDeposit.qrMessageId);
          if (deleted) {
            console.log(`✅ QR message ${user.activeDeposit.qrMessageId} deleted (SUCCESS)`);
          }
        }
        
        user.balance = (user.balance || 0) + Number(finalBalanceAmount);
        user.activeDeposit = null;
        userDatabase.set(userId, user);
        
        logActivity(ctx, 'DEPOSIT_SUCCESS', `Amount: Rp ${finalBalanceAmount.toLocaleString('id-ID')}`);
        
        await ctx.telegram.sendMessage(userId, 
          `✅ **Deposit Berhasil!**\n\n💰 Pembayaran berhasil diverifikasi\n💳 Saldo bertambah: Rp ${finalBalanceAmount.toLocaleString('id-ID')}\n🏦 Total Saldo: Rp ${user.balance.toLocaleString('id-ID')}\n\n🎉 Terima kasih telah menggunakan layanan kami!`, 
          { parse_mode: 'Markdown' }
        );
        
      } else if (status === 'expired') {
        clearDepositWatcher(depositId);
        
        // Delete QR message
        if (user.activeDeposit.qrMessageId) {
          const deleted = await safeDeleteMessage(ctx, userId, user.activeDeposit.qrMessageId);
          if (deleted) {
            console.log(`✅ QR message ${user.activeDeposit.qrMessageId} deleted (EXPIRED)`);
          }
        }
        
        user.activeDeposit = null;
        userDatabase.set(userId, user);
        
        await ctx.telegram.sendMessage(userId, 
          '⏰ **Deposit Kedaluwarsa**\n\nWaktu pembayaran telah habis. QR Code sudah tidak berlaku.\n\n💡 Silakan buat deposit baru dengan /deposit <nominal>', 
          { parse_mode: 'Markdown' }
        );
        
      } else if (status === 'cancel') {
        clearDepositWatcher(depositId);
        
        // Delete QR message
        if (user.activeDeposit.qrMessageId) {
          const deleted = await safeDeleteMessage(ctx, userId, user.activeDeposit.qrMessageId);
          if (deleted) {
            console.log(`✅ QR message ${user.activeDeposit.qrMessageId} deleted (CANCELLED)`);
          }
        }
        
        user.activeDeposit = null;
        userDatabase.set(userId, user);
        
        await ctx.telegram.sendMessage(userId, 
          '❌ **Deposit Dibatalkan**\n\nDeposit telah dibatalkan oleh sistem.\n\n💡 Silakan buat deposit baru jika diperlukan.', 
          { parse_mode: 'Markdown' }
        );
      }
      // For 'pending' status, just continue checking without action
    }
  } catch (error) {
    console.error('Check deposit status error:', error);
    // Don't clear watcher on API errors, keep trying
  }
}

// ====== DEPOSIT COMMAND ======
bot.command('deposit', async (ctx) => {
  try {
    registerUser(ctx);
    logActivity(ctx, 'COMMAND_DEPOSIT', ctx.message.text);
    
    const user = userDatabase.get(ctx.from.id);
    
    // Check if user already has active deposit
    if (user.activeDeposit) {
      return ctx.reply('⚠️ Anda masih memiliki deposit aktif. Gunakan /canceldepo untuk membatalkan deposit sebelumnya.');
    }
    
    const args = ctx.message.text.split(' ');
    let requestedAmount = parseInt(args[1]);
    
    if (!requestedAmount || isNaN(requestedAmount)) {
      return ctx.reply('❌ Format salah!\n\n📝 Gunakan: /deposit <nominal>\n📋 Contoh: /deposit 5000');
    }
    
    if (requestedAmount < MIN_DEPOSIT) {
      return ctx.reply(`❌ Nominal terlalu kecil!\n\n💰 Minimal deposit: Rp ${MIN_DEPOSIT.toLocaleString('id-ID')}`);
    }
    
    if (requestedAmount > MAX_DEPOSIT) {
      return ctx.reply(`❌ Nominal terlalu besar!\n\n💰 Maksimal deposit: Rp ${MAX_DEPOSIT.toLocaleString('id-ID')}`);
    }
    
    // Calculate deposit amounts including tax
    const depositAmounts = calculateDepositAmounts(requestedAmount);
    
    let ref = crypto.randomBytes(7).toString('hex').toUpperCase();
    
    logActivity(ctx, 'DEPOSIT_PROCESSING', 
      `Requested: Rp ${depositAmounts.requestedAmount.toLocaleString('id-ID')}, ` +
      `Tax: Rp ${depositAmounts.taxAmount.toLocaleString('id-ID')}, ` +
      `Total to Pay: Rp ${depositAmounts.totalToPay.toLocaleString('id-ID')}, ` +
      `Ref: ${ref}`);
    
    const processingMsg = await ctx.reply('⌛ Memproses deposit...');

    // Check API Key
    if (!API_KEY) {
      await safeDeleteMessage(ctx, ctx.chat.id, processingMsg.message_id);
      return ctx.reply('❌ Error: API Key tidak dikonfigurasi. Hubungi admin.');
    }

    try {
      // Send the TOTAL amount (including tax) to Atlantic API for QR generation
      const requestData = {
        nominal: depositAmounts.totalToPay, // Send total amount to pay
        api_key: API_KEY,
        reff_id: ref,
        type: "ewallet",
        metode: "qrisfast"
      };

      const response = await makeApiRequest('/deposit/create', requestData);

      await safeDeleteMessage(ctx, ctx.chat.id, processingMsg.message_id);

      // Check response format
      if (response && response.status === true && response.data) {
        const depositData = response.data;
        
        // Store active deposit info
        user.activeDeposit = {
          id: depositData.id,
          ref: depositData.reff_id,
          requestedAmount: depositAmounts.requestedAmount,
          taxAmount: depositAmounts.taxAmount,
          totalToPay: depositAmounts.totalToPay,
          finalBalance: depositAmounts.finalBalance,
          created_at: new Date().toISOString(),
          qrMessageId: null // Will be updated after QR is sent
        };
        userDatabase.set(ctx.from.id, user);
        
        logActivity(ctx, 'DEPOSIT_QR_GENERATED', `Deposit ID: ${depositData.id}`);
        
        // The QR from Atlantic should automatically contain the correct amount (totalToPay)
        // Generate QR Code using the qr_string from Atlantic response
        const qrBuffer = await QRCode.toBuffer(depositData.qr_string, {
          width: 400,
          margin: 2,
          errorCorrectionLevel: 'H'
        });

        const textpayment = `💳 *DEPOSIT BERHASIL DIBUAT*

🆔 ID Payment: \`${depositData.reff_id}\`
💰 Saldo yang akan didapat: Rp ${depositAmounts.requestedAmount.toLocaleString('id-ID')}
🏦 Biaya admin: Rp ${depositAmounts.taxAmount.toLocaleString('id-ID')}
💵 **Total yang harus dibayar: Rp ${depositAmounts.totalToPay.toLocaleString('id-ID')}**
📊 Status: ${depositData.status}
⏰ Dibuat: ${depositData.created_at}
⌛ Kadaluarsa: ${depositData.expired_at}

❌ Ketik /canceldepo untuk membatalkan
🔄 Ketik /cekstatus untuk mengecek status

_Scan QR Code di atas untuk pembayaran_`;

        // Send QR message and get the message ID
        const qrMessage = await ctx.replyWithPhoto(
          { source: qrBuffer },
          { 
            caption: textpayment,
            parse_mode: 'Markdown'
          }
        );

        // IMPORTANT: Store the QR message ID so it can be deleted later
        user.activeDeposit.qrMessageId = qrMessage.message_id;
        userDatabase.set(ctx.from.id, user);
        
        console.log(`📱 QR message sent with ID: ${qrMessage.message_id} for deposit ${depositData.id}`);
        console.log(`💰 QR Amount: Rp ${depositAmounts.totalToPay.toLocaleString('id-ID')} (includes tax)`);

        // Start auto status checking - pass the final balance amount (what user will get)
        startDepositWatcher(ctx, depositData.id, ctx.from.id, depositAmounts.finalBalance);

      } else {
        // Handle API response yang tidak sesuai format
        let errorMessage = '⚠️ Response API tidak sesuai format';
        
        if (response?.status === false) {
          errorMessage = `❌ API Error: ${response.message || 'Unknown error'}`;
          
          if (response.message === 'Invalid Credential' || response.code === 403) {
            errorMessage = `❌ **API KEY INVALID!**

🔑 API Key tidak valid atau expired
📞 Hubungi admin untuk update API Key  
🔗 Check: https://atlantich2h.com/developer

_Current API: ${API_KEY.substring(0, 10)}..._`;
          }
        }
        
        logActivity(ctx, 'DEPOSIT_API_ERROR', errorMessage);
        await ctx.reply(errorMessage, { parse_mode: 'Markdown' });
      }

    } catch (apiError) {
      await safeDeleteMessage(ctx, ctx.chat.id, processingMsg.message_id);
      
      let errorMsg = '⚠️ Gagal memproses deposit.';
      
      if (apiError.response?.status === 403 || 
          apiError.response?.data?.message === 'Invalid Credential') {
        errorMsg = `❌ **API KEY INVALID!**

🔑 API Key tidak valid atau expired
📞 Hubungi admin untuk update API Key

_Current API: ${API_KEY.substring(0, 10)}..._`;
      } else if (apiError.response?.data?.message) {
        errorMsg = `❌ API Error: ${apiError.response.data.message}`;
      } else if (apiError.code === 'ENOTFOUND') {
        errorMsg = '❌ Tidak dapat terhubung ke server Atlantich2h';
      } else if (apiError.code === 'ETIMEDOUT') {
        errorMsg = '❌ Request timeout. Server lambat respond.';
      }
      
      logActivity(ctx, 'DEPOSIT_ERROR', errorMsg);
      await ctx.reply(errorMsg, { parse_mode: 'Markdown' });
    }

  } catch (error) {
    console.error('Deposit command error:', error);
    logActivity(ctx, 'DEPOSIT_SYSTEM_ERROR', error.message);
    ctx.reply('⚠️ Terjadi kesalahan sistem. Silakan coba lagi.');
  }
});

// ====== CANCEL DEPOSIT COMMAND ======
bot.command('canceldepo', async (ctx) => {
  try {
    registerUser(ctx);
    const user = userDatabase.get(ctx.from.id);
    
    if (!user.activeDeposit) {
      return ctx.reply('ℹ️ Anda tidak memiliki deposit aktif.');
    }
    
    const depositId = user.activeDeposit.id;
    const qrMessageId = user.activeDeposit.qrMessageId;
    
    console.log(`🔄 Attempting to cancel deposit ${depositId} with QR message ${qrMessageId}`);
    
    // Delete QR message FIRST, regardless of API success
    let qrDeleted = false;
    if (qrMessageId) {
      try {
        qrDeleted = await safeDeleteMessage(ctx, ctx.from.id, qrMessageId);
        if (qrDeleted) {
          console.log(`✅ QR message ${qrMessageId} deleted (MANUAL CANCEL)`);
        } else {
          console.log(`⚠️ QR message ${qrMessageId} could not be deleted (may not exist)`);
        }
      } catch (deleteError) {
        console.error('Error deleting QR message on manual cancel:', deleteError.message);
      }
    }
    
    // Try to cancel via API (don't fail if this doesn't work)
    try {
      await makeApiRequest('/deposit/cancel', { 
        api_key: API_KEY, 
        id: depositId 
      });
      console.log(`✅ Deposit ${depositId} cancelled via API`);
    } catch (apiError) {
      console.error('Cancel API error (non-critical):', apiError.message);
    }
    
    // Clear watcher and reset user state
    clearDepositWatcher(depositId);
    user.activeDeposit = null;
    userDatabase.set(ctx.from.id, user);
    
    logActivity(ctx, 'DEPOSIT_CANCELLED', `Deposit ID: ${depositId}, QR Deleted: ${qrDeleted}`);
    
    const successMsg = qrDeleted 
      ? '✅ Deposit berhasil dibatalkan dan QR Code telah dihapus.'
      : '✅ Deposit berhasil dibatalkan.';
    
    await ctx.reply(successMsg);
    
  } catch (error) {
    console.error('Cancel deposit error:', error);
    ctx.reply('⚠️ Terjadi kesalahan saat membatalkan deposit.');
  }
});

// ====== CHECK STATUS COMMAND ======
bot.command('cekstatus', async (ctx) => {
  try {
    registerUser(ctx);
    const user = userDatabase.get(ctx.from.id);
    
    if (!user.activeDeposit) {
      return ctx.reply('ℹ️ Anda tidak memiliki deposit aktif.');
    }
    
    const processingMsg = await ctx.reply('🔄 Mengecek status deposit...');
    
    try {
      const response = await makeApiRequest('/deposit/status', {
        api_key: API_KEY,
        id: user.activeDeposit.id
      });
      
      await safeDeleteMessage(ctx, ctx.chat.id, processingMsg.message_id);
      
      if (response && response.status === true && response.data) {
        const status = response.data.status;
        const statusEmoji = status === 'success' ? '✅' : 
                          status === 'pending' ? '⏳' : 
                          status === 'expired' ? '⏰' : '❌';
        
        await ctx.reply(
          `📊 *STATUS DEPOSIT*\n\n` +
          `🆔 ID: ${user.activeDeposit.ref}\n` +
          `💰 Saldo yang akan didapat: Rp ${user.activeDeposit.requestedAmount.toLocaleString('id-ID')}\n` +
          `🏦 Biaya admin: Rp ${user.activeDeposit.taxAmount.toLocaleString('id-ID')}\n` +
          `💵 Total dibayar: Rp ${user.activeDeposit.totalToPay.toLocaleString('id-ID')}\n` +
          `${statusEmoji} Status: ${status.toUpperCase()}`,
          { parse_mode: 'Markdown' }
        );
      } else {
        await ctx.reply('❌ Gagal mengecek status deposit.');
      }
    } catch (error) {
      await safeDeleteMessage(ctx, ctx.chat.id, processingMsg.message_id);
      await ctx.reply('❌ Terjadi kesalahan saat mengecek status.');
    }
    
  } catch (error) {
    console.error('Check status error:', error);
    ctx.reply('⚠️ Terjadi kesalahan sistem.');
  }
});

// ====== BALANCE & HELP ======
bot.command('balance', async (ctx) => {
  registerUser(ctx);
  const user = userDatabase.get(ctx.from.id);
  logActivity(ctx, 'COMMAND_BALANCE', `Current balance: Rp ${user.balance.toLocaleString('id-ID')}`);

  await ctx.reply(
    `💰 *SALDO ANDA*\n\nRp ${user.balance.toLocaleString('id-ID')}\n\n_Update: ${formatWIB()}_`,
    { parse_mode: 'Markdown' }
  );
});

bot.command('help', async (ctx) => {
  logActivity(ctx, 'COMMAND_HELP', 'User requested help');
  await ctx.reply(
    `🆘 *BANTUAN BOT*\n\n` +
      `📋 *Perintah Tersedia:*\n` +
      `• /start - Mulai bot\n` +
      `• /deposit <nominal> - Deposit saldo\n` +
      `• /withdraw <nominal> - Withdraw saldo\n` +
      `• /balance - Cek saldo\n` +
      `• /cekstatus - Cek status deposit\n` +
      `• /canceldepo - Batalkan deposit aktif\n` +
      `• /help - Bantuan ini\n\n` +
      `💡 *Tips:*\n` +
      `• Gunakan menu tombol untuk navigasi\n` +
      `• Deposit minimal Rp ${MIN_DEPOSIT.toLocaleString('id-ID')}\n` +
      `• Deposit maksimal Rp ${MAX_DEPOSIT.toLocaleString('id-ID')}\n` +
      `• Withdraw minimal Rp ${MIN_WITHDRAWAL.toLocaleString('id-ID')}\n` +
      `• Withdraw maksimal Rp ${MAX_WITHDRAWAL.toLocaleString('id-ID')}\n` +
      `• Pembayaran via QRIS\n` +
      `• Biaya admin: ${TAX_PERCENTAGE}% + Rp ${TAX_FIXED.toLocaleString('id-ID')}\n` +
      `• Biaya withdraw: Rp ${WITHDRAWAL_FEE.toLocaleString('id-ID')}\n` +
      `• Status deposit akan dicek otomatis setiap 10 detik\n` +
      `• QR Code akan terhapus otomatis saat deposit selesai/dibatalkan`,
    { parse_mode: 'Markdown' }
  );
});

// ====== WITHDRAWAL SYSTEM ======
// === Ambil List Bank ===
async function getBankList() {
  try {
    const responsebank = await makeApiRequest("/transfer/bank_list", {
      api_key: API_KEY
    });
      
    console.log('Response From API:', responsebank);
    if (responsebank.status === true && responsebank.data) {
      return responsebank.data;
    } else {
      throw new Error(responsebank.message || 'Gagal mengambil list bank');
    }
  } catch (err) {
    console.error("Error getBankList:", err.message);
    return [];
  }
}

async function checkRekening(bankCode, accountNumber) {
  try {
    const responsecheck = await makeApiRequest('/transfer/cek_rekening', {
      api_key: API_KEY,
      bank_code: bankCode,
      account_number: accountNumber
    });
    console.log('Response From API:', responsecheck);
    
    if (responsecheck.status && responsecheck.data) {
      return responsecheck.data;
    } else {
      throw new Error(responsecheck.message || 'Gagal cek data akun');
    }
  } catch (err) {
    console.error("Error checkRekening:", err.message);
    return null; // Return null instead of empty array
  }
}

async function getProfile() {
  try {
    const responsepp = await makeApiRequest('/get_profile', {
      api_key: API_KEY
    });
    
    if (responsepp.status && responsepp.data) {
      return responsepp.data;
    } else {
      throw new Error(responsepp.message || 'Gagal cek data akun');
    }
  } catch (err) {
    console.error("Error getProfile:", err.message);
    return null; // Return null instead of empty array
  }
}

async function statusTransfer(refId) {
  try {
    const responsestatuswd = await makeApiRequest('/transfer/status', {
      api_key: API_KEY,
      id: refId
    });
    
    if (responsestatuswd.status && responsestatuswd.data) {
      return responsestatuswd.data;
    } else {
      throw new Error(responsestatuswd.message || 'Gagal ambil data status withdrawal');
    }
  } catch (err) {
    console.error('Error check status withdrawal:', err.message);
    return null; // Return null instead of empty array
  }
}

async function createTransfer(kodeBank, refId, norek, nama, nominalwd) {
  try {
    const responsecreatewd = await makeApiRequest('/transfer/create', {
      api_key: API_KEY,
      nominal: nominalwd,
      ref_id: refId,
      nomor_akun: norek,
      nama_pemilik: nama,
      kode_bank: kodeBank
    });
    
    if (responsecreatewd.status && responsecreatewd.data) {
      return responsecreatewd.data;
    } else {
      throw new Error(responsecreatewd.message || 'Gagal proses data withdrawal');
    }
  } catch (err) {
    console.error('Error create withdrawal invoice:', err.message);
    return null; // Return null instead of empty array
  }
}

// ===== COMMAND LISTBANK =====
bot.command("listbank", async (ctx) => {
  try {
    // === Cek OWNER ===
    if (String(ctx.from.id) !== String(process.env.OWNER_ID)) {
      console.log(`${ctx.from.username} mencoba akses fitur listbank untuk withdrawal`);
      return ctx.reply("⚠️ Maaf, fitur ini hanya khusus owner");
    }

    logActivity(ctx, "COMMAND_LISTBANK", "User requested listbank");

    const ITEMS_PER_PAGE = 46;

    // === Buat folder utils jika belum ada ===
    const utilsbankDir = path.join(__dirname, "utils");
    if (!fs.existsSync(utilsbankDir)) {
      fs.mkdirSync(utilsbankDir, { recursive: true });
    }

    // === Ambil daftar bank ===
    const bankList = await getBankList();
    
    if (!bankList || bankList.length === 0) {
      return ctx.reply("❌ Gagal mengambil daftar bank atau daftar kosong.");
    }

    // === Simpan ke utils/bank.json ===
    const bankFilePath = path.join(utilsbankDir, "bank.json");
    fs.writeFileSync(bankFilePath, JSON.stringify(bankList, null, 2));

    // === Paging function ===
    const sendPage = async (page = 1) => {
      const start = (page - 1) * ITEMS_PER_PAGE;
      const end = start + ITEMS_PER_PAGE;
      const pageItems = bankList.slice(start, end);

      if (pageItems.length === 0) {
        return ctx.reply("❌ Tidak ada data di halaman ini.");
      }

      let text = `📑 **List Bank (Page ${page})**\n\n`;
      pageItems.forEach((bank, i) => {
        text += `${start + i + 1}. ${bank.code} - ${bank.name}\n`;
      });

      const totalPages = Math.ceil(bankList.length / ITEMS_PER_PAGE);

      await ctx.reply(text, {
        parse_mode: "Markdown",
        ...Markup.inlineKeyboard([
          [
            ...(page > 1 ? [Markup.button.callback("⬅️ Prev", `listbank_prev_${page - 1}`)] : []),
            ...(page < totalPages ? [Markup.button.callback("Next ➡️", `listbank_next_${page + 1}`)] : []),
          ],
        ]),
      });
    };

    // === Kirim halaman pertama ===
    await sendPage(1);

  } catch (err) {
    console.error("Error listbank:", err);
    await ctx.reply("❌ Terjadi error saat ambil list bank.");
  }
});

// === Action handler prev/next (moved outside of command) ===
bot.action(/listbank_(prev|next)_(\d+)/, async (ctx) => {
  try {
    const [, , pageStr] = ctx.match;
    const page = parseInt(pageStr);

    // Read bank list from file
    const bankFilePath = path.join(__dirname, "utils", "bank.json");
    if (!fs.existsSync(bankFilePath)) {
      return ctx.answerCbQuery("❌ Data bank tidak ditemukan. Jalankan /listbank terlebih dahulu.");
    }
    
    const bankList = JSON.parse(fs.readFileSync(bankFilePath, 'utf8'));
    const ITEMS_PER_PAGE = 46;
    
    const start = (page - 1) * ITEMS_PER_PAGE;
    const end = start + ITEMS_PER_PAGE;
    const pageItems = bankList.slice(start, end);

    if (pageItems.length === 0) {
      return ctx.answerCbQuery("❌ Tidak ada data di halaman ini.");
    }

    let text = `📑 **List Bank (Page ${page})**\n\n`;
    pageItems.forEach((bank, i) => {
      text += `${start + i + 1}. ${bank.code} - ${bank.name}\n`;
    });

    const totalPages = Math.ceil(bankList.length / ITEMS_PER_PAGE);

    await ctx.answerCbQuery().catch(() => {});
    await ctx.editMessageText(text, {
      parse_mode: "Markdown",
      ...Markup.inlineKeyboard([
        [
          ...(page > 1 ? [Markup.button.callback("⬅️ Prev", `listbank_prev_${page - 1}`)] : []),
          ...(page < totalPages ? [Markup.button.callback("Next ➡️", `listbank_next_${page + 1}`)] : []),
        ],
      ]),
    });
  } catch (err) {
    console.error("Error pagination listbank:", err);
    await ctx.answerCbQuery("❌ Gagal memuat halaman.").catch(() => {});
  }
});

bot.command('withdrawal', async (ctx) => {
    logActivity(ctx, 'COMMAND_Withdrawal', `${ctx.from.username} sedang melakukan Withdrawal`);
    
    // Check if user is owner
    if (ctx.from.id.toString() !== process.env.OWNER_ID) {
        logActivity(ctx, 'COMMAND_Withdrawal', `${ctx.from.username} mencoba mengetik /withdrawal`);
        await ctx.reply('Maaf, fitur ini hanya untuk owner');
        return;
    }
    
    // Register owner as user if not exists
    registerUser(ctx);
    const ownerId = ctx.from.id;
    const ownerUser = userDatabase.get(ownerId) || { balance: 0 };
    
    // Parse command arguments
    let args = ctx.message.text.split(' ');
    
    if (args.length < 4) {
        await ctx.reply(
            `📋 *FORMAT WITHDRAWAL*\n\n` +
            `Gunakan: \`/withdrawal <kodeBank> <nomor> <nominal>\`\n` +
            `Contoh: \`/withdrawal BCA 1234567890 100000\`\n\n` +
            `📋 *KETENTUAN:*\n` +
            `• Minimal: Rp 12.500\n` +
            `• Maksimal: Rp 50.000.000\n` +
            `• Biaya admin: Rp 2.000\n\n` +
            `💰 *Saldo Akun Anda:* Rp ${ownerUser.balance.toLocaleString('id-ID')}`,
            { parse_mode: 'Markdown' }
        );
        return;
    }
    
    let bankCode = args[1].toUpperCase();
    let accountNumber = args[2];
    let nominal = args[3];
    
    // Function to convert phone number format from 62xxx to 08xxx
    function convertPhoneFormat(phoneNumber) {
        phoneNumber = phoneNumber.toString();
        
        if (phoneNumber.startsWith('62')) {
            return '0' + phoneNumber.substring(2);
        }
        if (phoneNumber.startsWith('+62')) {
            return '0' + phoneNumber.substring(3);
        }
        if (phoneNumber.startsWith('08')) {
            return phoneNumber;
        }
        return phoneNumber;
    }
    
    // Convert account number format if it's a phone number
    accountNumber = convertPhoneFormat(accountNumber);
    
    // Validate nominal
    if (isNaN(nominal) || parseInt(nominal) <= 0) {
        await ctx.reply('❌ Nominal harus berupa angka yang valid');
        return;
    }
    
    const nominalInt = parseInt(nominal);
    const adminFee = 2000;
    const totalAmount = nominalInt + adminFee;
    
    // Check minimum and maximum withdrawal limits
    if (nominalInt < 10000) {
        await ctx.reply(`❌ Nominal withdrawal minimum adalah Rp 10.000\nNominal yang diminta: Rp ${nominalInt.toLocaleString('id-ID')}`);
        return;
    }
    
    if (nominalInt > 50000000) {
        await ctx.reply(`❌ Nominal withdrawal maksimum adalah Rp 50.000.000\nNominal yang diminta: Rp ${nominalInt.toLocaleString('id-ID')}`);
        return;
    }
    
    // Check owner account balance first
    if (ownerUser.balance < totalAmount) {
        await ctx.reply(
            `❌ *Saldo Akun Tidak Cukup!*\n\n` +
            `💰 Saldo Anda: Rp ${ownerUser.balance.toLocaleString('id-ID')}\n` +
            `💸 Nominal Withdrawal: Rp ${nominalInt.toLocaleString('id-ID')}\n` +
            `💳 Biaya Admin: Rp ${adminFee.toLocaleString('id-ID')}\n` +
            `📊 Total Dibutuhkan: Rp ${totalAmount.toLocaleString('id-ID')}\n` +
            `💸 Kekurangan: Rp ${(totalAmount - ownerUser.balance).toLocaleString('id-ID')}\n\n` +
            `💡 Silakan deposit saldo terlebih dahulu.`,
            { parse_mode: 'Markdown' }
        );
        return;
    }
    
    // Generate reference ID
    let refId = crypto.randomBytes(8).toString('hex').toUpperCase();
    
    try {
        // Show initial processing message with balance info
        await ctx.reply(
            `🔄 *MEMPROSES WITHDRAWAL*\n\n` +
            `💰 Saldo Akun: Rp ${ownerUser.balance.toLocaleString('id-ID')}\n` +
            `💸 Withdrawal: Rp ${nominalInt.toLocaleString('id-ID')}\n` +
            `💳 Biaya Admin: Rp ${adminFee.toLocaleString('id-ID')}\n` +
            `📊 Total: Rp ${totalAmount.toLocaleString('id-ID')}\n` +
            `🏦 Bank: ${bankCode}\n` +
            `📋 Rekening: ${accountNumber}\n\n` +
            `⏳ Mengecek H2H balance...`,
            { parse_mode: 'Markdown' }
        );
        
        // Step 1: Check H2H account balance
        console.log('Calling getProfile()...');
        const getProfileResponse = await getProfile();
        console.log('getProfile response:', JSON.stringify(getProfileResponse, null, 2));
        
        if (!getProfileResponse) {
            await ctx.reply('❌ Gagal mengambil data profil H2H');
            return;
        }
        
        // Try different possible response structures
        let h2hBalance = 0;
        if (getProfileResponse.balance !== undefined) {
            h2hBalance = getProfileResponse.balance;
        } else if (getProfileResponse.data && getProfileResponse.data.balance !== undefined) {
            h2hBalance = getProfileResponse.data.balance;
        } else {
            await ctx.reply(`❌ Tidak dapat menemukan balance dalam response\nResponse keys: ${Object.keys(getProfileResponse).join(', ')}`);
            return;
        }
        
        if (h2hBalance < totalAmount) {
            await ctx.reply(
                `❌ *Saldo H2H Tidak Mencukupi!*\n\n` +
                `💎 Balance H2H: Rp ${h2hBalance.toLocaleString('id-ID')}\n` +
                `📊 Total Dibutuhkan: Rp ${totalAmount.toLocaleString('id-ID')}\n` +
                `💸 Kekurangan H2H: Rp ${(totalAmount - h2hBalance).toLocaleString('id-ID')}\n\n` +
                `💡 Saldo akun Anda tidak akan dipotong.`,
                { parse_mode: 'Markdown' }
            );
            return;
        }
        
        await ctx.reply(
            `✅ *Balance Check Passed*\n\n` +
            `💎 Balance H2H: Rp ${h2hBalance.toLocaleString('id-ID')}\n` +
            `💰 Saldo Akun: Rp ${ownerUser.balance.toLocaleString('id-ID')}\n` +
            `📊 Total Withdrawal: Rp ${totalAmount.toLocaleString('id-ID')}\n\n` +
            `🔄 Memvalidasi rekening...`,
            { parse_mode: 'Markdown' }
        );
        
        // Step 2: Check rekening validity and get account details
        const checkRekeningResponse = await checkRekening(bankCode, accountNumber);
        
        if (!checkRekeningResponse) {
            await ctx.reply(`❌ Gagal memvalidasi rekening!\nBank: ${bankCode}\nNomor: ${accountNumber}`);
            return;
        }
        
        const isValidAccount = checkRekeningResponse?.status === 'valid';
        
        if (!isValidAccount) {
            await ctx.reply(
                `❌ *Rekening Tidak Valid!*\n\n` +
                `🏦 Bank: ${bankCode}\n` +
                `📋 Nomor: ${accountNumber}\n` +
                `📊 Status: ${checkRekeningResponse?.status || 'undefined'}\n` +
                `❗ Error: ${checkRekeningResponse?.message || 'Unknown error'}\n\n` +
                `💡 Saldo akun Anda tidak akan dipotong.`,
                { parse_mode: 'Markdown' }
            );
            return;
        }
        
        const accountName = checkRekeningResponse?.nama_pemilik || 
                           checkRekeningResponse?.name || 
                           'Unknown';
        
        await ctx.reply(
            `✅ *Rekening Valid!*\n\n` +
            `🏦 Bank: ${bankCode}\n` +
            `📋 Nomor: ${accountNumber}\n` +
            `👤 Nama Penerima: ${accountName}\n\n` +
            `💰 Memotong saldo akun dan memproses withdrawal...`,
            { parse_mode: 'Markdown' }
        );
        
        // Step 3: Deduct owner balance BEFORE creating transfer
        ownerUser.balance = ownerUser.balance - totalAmount;
        userDatabase.set(ownerId, ownerUser);
        
        console.log(`💰 Saldo owner dipotong: Rp ${totalAmount.toLocaleString('id-ID')}, Sisa: Rp ${ownerUser.balance.toLocaleString('id-ID')}`);
        
        // Log balance deduction
        logActivity(ctx, 'WITHDRAWAL_BALANCE_DEDUCTED', `Amount: Rp ${totalAmount.toLocaleString('id-ID')}, Remaining: Rp ${ownerUser.balance.toLocaleString('id-ID')}`);
        
        // Step 4: Create transfer request
        const responseCreateWd = await createTransfer(bankCode, refId, accountNumber, accountName, nominalInt);
        
        if (!responseCreateWd) {
            // Refund balance if transfer creation failed
            ownerUser.balance = ownerUser.balance + totalAmount;
            userDatabase.set(ownerId, ownerUser);
            
            await ctx.reply(
                `❌ *Gagal Membuat Transfer Request!*\n\n` +
                `🔗 Reference ID: ${refId}\n` +
                `💰 Saldo dikembalikan: Rp ${totalAmount.toLocaleString('id-ID')}\n` +
                `🏦 Total Saldo: Rp ${ownerUser.balance.toLocaleString('id-ID')}`,
                { parse_mode: 'Markdown' }
            );
            
            logActivity(ctx, 'WITHDRAWAL_REFUND', `Transfer creation failed, refunded: Rp ${totalAmount.toLocaleString('id-ID')}`);
            return;
        }
        
        // Create withdrawal data object
        const withdrawalData = {
            timestamp: new Date().toISOString(),
            referenceId: refId,
            userId: ctx.from.id,
            username: ctx.from.username,
            namarekening: accountName,
            kodeBank: bankCode,
            norek: accountNumber,
            nominal: nominalInt,
            adminFee: adminFee,
            totalAmount: totalAmount,
            h2hBalance: h2hBalance,
            ownerBalanceBefore: ownerUser.balance + totalAmount, // Before deduction
            ownerBalanceAfter: ownerUser.balance, // After deduction
            status: (responseCreateWd.success === true || 
                    responseCreateWd.status === 'success' || 
                    responseCreateWd.status === 'SUCCESS') ? 'SUCCESS' : 
                   (responseCreateWd.status === 'pending' || 
                    responseCreateWd.status === 'PENDING') ? 'PENDING' : 'FAILED'
        };
        
        // Save withdrawal data
        const utilsDir = path.join(__dirname, 'utils');
        if (!fs.existsSync(utilsDir)) {
            fs.mkdirSync(utilsDir, { recursive: true });
        }
        
        const withdrawalFilePath = path.join(utilsDir, 'withdrawal.json');
        let existingData = [];
        if (fs.existsSync(withdrawalFilePath)) {
            try {
                const fileContent = fs.readFileSync(withdrawalFilePath, 'utf8');
                existingData = JSON.parse(fileContent);
            } catch (error) {
                console.error('Error reading withdrawal.json:', error);
                existingData = [];
            }
        }
        
        existingData.push(withdrawalData);
        fs.writeFileSync(withdrawalFilePath, JSON.stringify(existingData, null, 2), 'utf8');
        
        // Calculate remaining H2H balance
        const remainingH2HBalance = h2hBalance - totalAmount;
        
        // Handle different response statuses
        if (responseCreateWd.status === "pending" || responseCreateWd.status === "PENDING") {
            await ctx.reply(
                `⏳ *WITHDRAWAL PENDING*\n\n` +
                `🔗 Reference ID: ${refId}\n` +
                `🏦 Bank: ${bankCode}\n` +
                `📋 Rekening: ${accountNumber}\n` +
                `👤 Penerima: ${accountName}\n` +
                `💰 Nominal: Rp ${nominalInt.toLocaleString('id-ID')}\n` +
                `💳 Biaya Admin: Rp ${adminFee.toLocaleString('id-ID')}\n` +
                `📊 Total: Rp ${totalAmount.toLocaleString('id-ID')}\n\n` +
                `💼 Saldo Akun Terpotong: Rp ${totalAmount.toLocaleString('id-ID')}\n` +
                `🏦 Sisa Saldo Akun: Rp ${ownerUser.balance.toLocaleString('id-ID')}\n` +
                `💎 Sisa H2H Balance: Rp ${remainingH2HBalance.toLocaleString('id-ID')}\n\n` +
                `⏳ Status withdrawal akan diupdate otomatis.`,
                { parse_mode: 'Markdown' }
            );
            
        } else if (responseCreateWd.status === "success" || responseCreateWd.status === "SUCCESS" || responseCreateWd.success === true) {
            await ctx.reply(
                `✅ *WITHDRAWAL BERHASIL!*\n\n` +
                `🔗 Reference ID: ${refId}\n` +
                `🏦 Bank: ${bankCode}\n` +
                `📋 Rekening: ${accountNumber}\n` +
                `👤 Penerima: ${accountName}\n` +
                `💰 Nominal: Rp ${nominalInt.toLocaleString('id-ID')}\n` +
                `💳 Biaya Admin: Rp ${adminFee.toLocaleString('id-ID')}\n` +
                `📊 Total: Rp ${totalAmount.toLocaleString('id-ID')}\n\n` +
                `✅ Saldo Akun Terpotong: Rp ${totalAmount.toLocaleString('id-ID')}\n` +
                `🏦 Sisa Saldo Akun: Rp ${ownerUser.balance.toLocaleString('id-ID')}\n` +
                `💎 Sisa H2H Balance: Rp ${remainingH2HBalance.toLocaleString('id-ID')}\n\n` +
                `🎉 Transfer berhasil diproses!`,
                { parse_mode: 'Markdown' }
            );
            
        } else {
            // Withdrawal failed, refund the balance
            ownerUser.balance = ownerUser.balance + totalAmount;
            userDatabase.set(ownerId, ownerUser);
            
            await ctx.reply(
                `❌ *WITHDRAWAL GAGAL!*\n\n` +
                `🔗 Reference ID: ${refId}\n` +
                `❗ Status: ${responseCreateWd.status || 'Unknown'}\n` +
                `❗ Error: ${responseCreateWd.message || 'Unknown error'}\n\n` +
                `💰 Saldo Dikembalikan: Rp ${totalAmount.toLocaleString('id-ID')}\n` +
                `🏦 Total Saldo Akun: Rp ${ownerUser.balance.toLocaleString('id-ID')}\n\n` +
                `💡 Silakan coba lagi atau hubungi support.`,
                { parse_mode: 'Markdown' }
            );
            
            logActivity(ctx, 'WITHDRAWAL_REFUND', `Withdrawal failed, refunded: Rp ${totalAmount.toLocaleString('id-ID')}`);
        }
        
        logActivity(ctx, 'COMMAND_Withdrawal', `Withdrawal processed - Ref: ${refId}, Status: ${withdrawalData.status}, Balance: Rp ${ownerUser.balance.toLocaleString('id-ID')}`);
        
    } catch (error) {
        console.error('Error processing withdrawal:', error);
        
        // Refund balance on error
        ownerUser.balance = ownerUser.balance + totalAmount;
        userDatabase.set(ownerId, ownerUser);
        
        // Save error data
        const errorData = {
            timestamp: new Date().toISOString(),
            referenceId: refId,
            userId: ctx.from.id,
            username: ctx.from.username,
            kodeBank: bankCode,
            norek: accountNumber,
            nominal: nominalInt,
            totalAmount: totalAmount,
            error: error.message,
            status: 'ERROR',
            balanceRefunded: true
        };
        
        // Save error to file
        try {
            const utilsDir = path.join(__dirname, 'utils');
            if (!fs.existsSync(utilsDir)) {
                fs.mkdirSync(utilsDir, { recursive: true });
            }
            
            const withdrawalFilePath = path.join(utilsDir, 'withdrawal.json');
            let existingData = [];
            
            if (fs.existsSync(withdrawalFilePath)) {
                const fileContent = fs.readFileSync(withdrawalFilePath, 'utf8');
                existingData = JSON.parse(fileContent);
            }
            
            existingData.push(errorData);
            fs.writeFileSync(withdrawalFilePath, JSON.stringify(existingData, null, 2), 'utf8');
        } catch (saveError) {
            console.error('Error saving error data:', saveError);
        }
        
        await ctx.reply(
            `❌ *Terjadi Kesalahan!*\n\n` +
            `🔗 Reference ID: ${refId}\n` +
            `❗ Error: ${error.message}\n\n` +
            `💰 Saldo Dikembalikan: Rp ${totalAmount.toLocaleString('id-ID')}\n` +
            `🏦 Total Saldo Akun: Rp ${ownerUser.balance.toLocaleString('id-ID')}`,
            { parse_mode: 'Markdown' }
        );
        
        logActivity(ctx, 'COMMAND_Withdrawal', `Withdrawal error - Ref: ${refId}, Error: ${error.message}, Refunded: Rp ${totalAmount.toLocaleString('id-ID')}`);
    }
});

//Transaksi System

// === Auto Update Configuration ===
const AUTO_UPDATE_INTERVAL = 120000; // 120 Seconds
let updateInterval = null;
let isUpdating = false;
let lastUpdateTime = null;
let updateCount = 0;

// === Ambil list harga dari API ===
async function getPriceList() {
  try {
    const responselistharga = await makeApiRequest("/layanan/price_list", {
      api_key: API_KEY,
      type: "prabayar"
    });

    console.log("Response From API:", responselistharga);

    if (responselistharga.status === true && responselistharga.data) {
      return responselistharga.data; // array produk asli
    } else {
      throw new Error(responselistharga.message || "Gagal mengambil list harga");
    }
  } catch (err) {
    console.error("Error getPriceList:", err.message);
    return [];
  }
}

// === Auto Update Price List Function ===
async function autoUpdatePriceList() {
  if (isUpdating) {
    console.log("⚠️ Update sudah berjalan, skip...");
    return;
  }

  isUpdating = true;
  updateCount++;
  
  try {
    console.log(`🔄 Auto update #${updateCount} - ${new Date().toLocaleString()}`);
    
    // === Ambil daftar harga dari API ===
    const priceList = await getPriceList();

    if (!priceList || priceList.length === 0) {
      console.error("❌ Auto update gagal: Data kosong dari API");
      return;
    }

    // === Simpan ke utils/listharga.json ===
    const utilsDir = path.join(__dirname, "utils");
    if (!fs.existsSync(utilsDir)) {
      fs.mkdirSync(utilsDir, { recursive: true });
    }
    
    const hargaFilePath = path.join(utilsDir, "listharga.json");
    
    // Backup file lama jika ada
    const backupPath = path.join(utilsDir, "listharga_backup.json");
    if (fs.existsSync(hargaFilePath)) {
      fs.copyFileSync(hargaFilePath, backupPath);
    }
    
    // Tulis file baru
    fs.writeFileSync(hargaFilePath, JSON.stringify(priceList, null, 2));
    
    lastUpdateTime = new Date();
    console.log(`✅ Auto update #${updateCount} berhasil - ${priceList.length} produk tersimpan`);
    
  } catch (err) {
    console.error("❌ Error auto update price list:", err.message);
    
    // Restore backup jika ada error
    const utilsDir = path.join(__dirname, "utils");
    const hargaFilePath = path.join(utilsDir, "listharga.json");
    const backupPath = path.join(utilsDir, "listharga_backup.json");
    
    if (fs.existsSync(backupPath) && !fs.existsSync(hargaFilePath)) {
      fs.copyFileSync(backupPath, hargaFilePath);
      console.log("📁 Backup file restored");
    }
  } finally {
    isUpdating = false;
  }
}

// === Start Auto Update System ===
function startAutoUpdatePriceList() {
  if (updateInterval) {
    console.log("⚠️ Auto update sudah berjalan");
    return;
  }

  console.log(`🚀 Starting auto update price list every ${AUTO_UPDATE_INTERVAL/1000} seconds`);
  
  // Update pertama langsung
  autoUpdatePriceList();
  
  // Set interval untuk update berikutnya
  updateInterval = setInterval(autoUpdatePriceList, AUTO_UPDATE_INTERVAL);
  
  console.log("✅ Auto update price list started");
}

// === Stop Auto Update System ===
function stopAutoUpdatePriceList() {
  if (updateInterval) {
    clearInterval(updateInterval);
    updateInterval = null;
    console.log("🛑 Auto update price list stopped");
  }
}

// === Get Update Status ===
function getUpdateStatus() {
  return {
    isActive: updateInterval !== null,
    isUpdating: isUpdating,
    lastUpdate: lastUpdateTime,
    updateCount: updateCount,
    interval: AUTO_UPDATE_INTERVAL / 1000
  };
}

// ===== Helper Grouping (by code) =====
function groupByCode(data) {
  const grouped = {};
  data.forEach((item) => {
    if (!grouped[item.code]) {
      grouped[item.code] = {
        code: item.code,
        items: [],
      };
    }
    grouped[item.code].items.push({
      name: item.name,
      price: item.price,
      status: item.status,
    });
  });
  return Object.values(grouped);
}

// ===== Helper Filter per kategori =====
function filterByCategory(data, kategori) {
  switch (kategori) {
    case "game":
      return data.filter((p) => /(PUBG|ML|FF|HOK|FCM)/i.test(p.code));
    case "pulsa":
      return data.filter((p) => /(BYU|S|SM|T|XL)/i.test(p.code));
    case "data":
      return data.filter((p) => /(DBYU|ISAK|SMD|TD|XLD)/i.test(p.code));
    case "ewallet":
      return data.filter((p) => /(DANA|OVO|GOPAY|LINKAJA)/i.test(p.code));
    default:
      return [];
  }
}

function getKategoriLabel(kategori) {
  switch (kategori) {
    case "game":
      return "🎮 Game";
    case "pulsa":
      return "📱 Pulsa";
    case "data":
      return "🌐 Data";
    case "ewallet":
      return "💰 E-Wallet";
    default:
      return "";
  }
}

// ===== COMMAND LISTHARGA (UPDATED) =====
bot.command("listharga", async (ctx) => {
  try {
    const args = ctx.message.text.split(" ");
    const categoryArg = args[1] ? args[1].toLowerCase() : null;

    // === Check if auto update is running ===
    if (!updateInterval) {
      await ctx.reply("🔄 Auto update belum aktif. Starting auto update...");
      startAutoUpdatePriceList();
      
      // Wait a moment for first update
      await new Promise(resolve => setTimeout(resolve, 3000));
    }

    // === Load from existing file or wait for update ===
    const hargaFilePath = path.join(__dirname, "utils", "listharga.json");
    let priceList = [];

    if (fs.existsSync(hargaFilePath)) {
      try {
        priceList = JSON.parse(fs.readFileSync(hargaFilePath, "utf8"));
      } catch (err) {
        console.error("Error reading listharga.json:", err);
      }
    }

    // If no data, try manual update
    if (!priceList || priceList.length === 0) {
      await ctx.reply("📥 Mengambil data terbaru dari API...");
      priceList = await getPriceList();
      
      if (!priceList || priceList.length === 0) {
        return ctx.reply("❌ Gagal mengambil daftar harga dari API.");
      }

      // Save immediately
      const utilsDir = path.join(__dirname, "utils");
      if (!fs.existsSync(utilsDir)) {
        fs.mkdirSync(utilsDir, { recursive: true });
      }
      fs.writeFileSync(hargaFilePath, JSON.stringify(priceList, null, 2));
    }

    // Kalau user belum pilih kategori
    if (!categoryArg) {
      const status = getUpdateStatus();
      return ctx.reply(
        `📑 **List Kategori Harga**\n\n` +
          `Gunakan perintah berikut untuk melihat detail:\n\n` +
          `- /listharga game 🎮\n` +
          `- /listharga pulsa 📱\n` +
          `- /listharga data 🌐\n` +
          `- /listharga ewallet 💰\n\n` +
          `🔄 Auto Update: ${status.isActive ? '✅ Aktif' : '❌ Tidak Aktif'}\n` +
          `📊 Total Produk: ${priceList.length}\n` +
          `🕒 Update Terakhir: ${status.lastUpdate ? status.lastUpdate.toLocaleString() : 'Belum ada'}\n` +
          `📈 Update Count: ${status.updateCount}`,
        { parse_mode: "Markdown" }
      );
    }

    // === Filter dan Group ===
    const filtered = filterByCategory(priceList, categoryArg);
    const grouped = groupByCode(filtered);

    if (grouped.length === 0) {
      return ctx.reply("❌ Data kategori ini tidak ditemukan.");
    }

    const ITEMS_PER_PAGE = 20;

    // === Paging function ===
    const sendPage = async (page = 1, data = grouped, kategori = categoryArg) => {
      const start = (page - 1) * ITEMS_PER_PAGE;
      const end = start + ITEMS_PER_PAGE;
      const pageItems = data.slice(start, end);

      if (pageItems.length === 0) {
        return ctx.reply("❌ Tidak ada data di halaman ini.");
      }

      const status = getUpdateStatus();
      let text = `📑 **List Harga ${getKategoriLabel(kategori)} (Page ${page})**\n`;
      text += `🔄 Last Update: ${status.lastUpdate ? status.lastUpdate.toLocaleTimeString() : 'Loading...'}\n\n`;
      
      pageItems.forEach((item, i) => {
        text += `${start + i + 1}. \`${item.code}\`\n`;
        item.items.forEach((sub) => {
          const statusIcon = sub.status === "available" ? "✅" : "❌";
          text += `   - ${sub.name} | Rp${sub.price} ${statusIcon}\n`;
        });
        text += `\n`;
      });

      const totalPages = Math.ceil(data.length / ITEMS_PER_PAGE);

      await ctx.reply(text, {
        parse_mode: "Markdown",
        ...Markup.inlineKeyboard([
          [
            ...(page > 1
              ? [Markup.button.callback("⬅️ Prev", `listharga_${kategori}_${page - 1}`)]
              : []),
            ...(page < totalPages
              ? [Markup.button.callback("Next ➡️", `listharga_${kategori}_${page + 1}`)]
              : []),
          ],
          [
            Markup.button.callback("🔄 Refresh", `refresh_${kategori}_${page}`)
          ]
        ]),
      });
    };

    // === Kirim halaman pertama ===
    await sendPage(1);
  } catch (err) {
    console.error("Error listharga:", err);
    await ctx.reply("❌ Terjadi error saat ambil list harga.");
  }
});

// ===== HANDLER PAGINATION (prev/next) =====
bot.action(/listharga_(game|pulsa|data|ewallet)_(\d+)/, async (ctx) => {
  try {
    const [, kategori, pageStr] = ctx.match;
    const page = parseInt(pageStr);

    const hargaFilePath = path.join(__dirname, "utils", "listharga.json");
    
    if (!fs.existsSync(hargaFilePath)) {
      return ctx.answerCbQuery("❌ Data harga tidak ditemukan. Jalankan /listharga terlebih dahulu.");
    }
    
    const allData = JSON.parse(fs.readFileSync(hargaFilePath, 'utf8'));

    const filtered = filterByCategory(allData, kategori);
    const grouped = groupByCode(filtered);

    const ITEMS_PER_PAGE = 20;
    const start = (page - 1) * ITEMS_PER_PAGE;
    const end = start + ITEMS_PER_PAGE;
    const pageItems = grouped.slice(start, end);

    const status = getUpdateStatus();
    let text = `📑 **List Harga ${getKategoriLabel(kategori)} (Page ${page})**\n`;
    text += `🔄 Last Update: ${status.lastUpdate ? status.lastUpdate.toLocaleTimeString() : 'Loading...'}\n\n`;
    
    pageItems.forEach((item, i) => {
      text += `${start + i + 1}. \`${item.code}\`\n`;
      item.items.forEach((sub) => {
        const statusIcon = sub.status === "available" ? "✅" : "❌";
        text += `   - ${sub.name} | Rp${sub.price} ${statusIcon}\n`;
      });
      text += `\n`;
    });

    const totalPages = Math.ceil(grouped.length / ITEMS_PER_PAGE);

    await ctx.answerCbQuery().catch(() => {});
    await ctx.editMessageText(text, {
      parse_mode: "Markdown",
      ...Markup.inlineKeyboard([
        [
          ...(page > 1
            ? [Markup.button.callback("⬅️ Prev", `listharga_${kategori}_${page - 1}`)]
            : []),
          ...(page < totalPages
            ? [Markup.button.callback("Next ➡️", `listharga_${kategori}_${page + 1}`)]
            : []),
        ],
        [
          Markup.button.callback("🔄 Refresh", `refresh_${kategori}_${page}`)
        ]
      ]),
    });
  } catch (err) {
    console.error("Error pagination listharga:", err);
    await ctx.answerCbQuery("❌ Gagal memuat halaman.").catch(() => {});
  }
});

// ===== HANDLER REFRESH BUTTON =====
bot.action(/refresh_(game|pulsa|data|ewallet)_(\d+)/, async (ctx) => {
  try {
    await ctx.answerCbQuery("🔄 Refreshing data...");
    
    const [, kategori, pageStr] = ctx.match;
    const page = parseInt(pageStr);

    // Force update price list
    await autoUpdatePriceList();

    const hargaFilePath = path.join(__dirname, "utils", "listharga.json");
    
    if (!fs.existsSync(hargaFilePath)) {
      return ctx.answerCbQuery("❌ Data harga tidak ditemukan.");
    }
    
    const allData = JSON.parse(fs.readFileSync(hargaFilePath, 'utf8'));
    const filtered = filterByCategory(allData, kategori);
    const grouped = groupByCode(filtered);

    const ITEMS_PER_PAGE = 20;
    const start = (page - 1) * ITEMS_PER_PAGE;
    const end = start + ITEMS_PER_PAGE;
    const pageItems = grouped.slice(start, end);

    const status = getUpdateStatus();
    let text = `📑 **List Harga ${getKategoriLabel(kategori)} (Page ${page})**\n`;
    text += `🔄 Last Update: ${status.lastUpdate ? status.lastUpdate.toLocaleTimeString() : 'Just now'}\n\n`;
    
    pageItems.forEach((item, i) => {
      text += `${start + i + 1}. \`${item.code}\`\n`;
      item.items.forEach((sub) => {
        const statusIcon = sub.status === "available" ? "✅" : "❌";
        text += `   - ${sub.name} | Rp${sub.price} ${statusIcon}\n`;
      });
      text += `\n`;
    });

    const totalPages = Math.ceil(grouped.length / ITEMS_PER_PAGE);

    await ctx.editMessageText(text, {
      parse_mode: "Markdown",
      ...Markup.inlineKeyboard([
        [
          ...(page > 1
            ? [Markup.button.callback("⬅️ Prev", `listharga_${kategori}_${page - 1}`)]
            : []),
          ...(page < totalPages
            ? [Markup.button.callback("Next ➡️", `listharga_${kategori}_${page + 1}`)]
            : []),
        ],
        [
          Markup.button.callback("🔄 Refresh", `refresh_${kategori}_${page}`)
        ]
      ]),
    });
  } catch (err) {
    console.error("Error refresh:", err);
    await ctx.answerCbQuery("❌ Gagal refresh data.").catch(() => {});
  }
});

// ===== ADMIN COMMANDS FOR AUTO UPDATE =====
bot.command("autoupdate", async (ctx) => {
  try {
    // Check if user is admin (add your admin check logic here)
    const userId = ctx.from.id;
    // if (!isAdmin(userId)) return;

    const args = ctx.message.text.split(" ");
    const action = args[1]?.toLowerCase();

    const status = getUpdateStatus();

    if (action === "start") {
      if (status.isActive) {
        return ctx.reply("⚠️ Auto update sudah berjalan.");
      }
      startAutoUpdatePriceList();
      return ctx.reply("✅ Auto update price list started!");
    }

    if (action === "stop") {
      if (!status.isActive) {
        return ctx.reply("⚠️ Auto update tidak sedang berjalan.");
      }
      stopAutoUpdatePriceList();
      return ctx.reply("🛑 Auto update price list stopped!");
    }

    if (action === "status") {
      return ctx.reply(
        `📊 **Auto Update Status**\n\n` +
        `🔄 Status: ${status.isActive ? '✅ Aktif' : '❌ Tidak Aktif'}\n` +
        `⏱️ Interval: ${status.interval} detik\n` +
        `🔄 Update Count: ${status.updateCount}\n` +
        `🕒 Last Update: ${status.lastUpdate ? status.lastUpdate.toLocaleString() : 'Belum ada'}\n` +
        `🔄 Currently Updating: ${status.isUpdating ? 'Ya' : 'Tidak'}`,
        { parse_mode: "Markdown" }
      );
    }

    // Default: show help
    ctx.reply(
      `🤖 **Auto Update Commands**\n\n` +
      `/autoupdate start - Mulai auto update\n` +
      `/autoupdate stop - Stop auto update\n` +
      `/autoupdate status - Cek status\n\n` +
      `Current Status: ${status.isActive ? '✅ Running' : '❌ Stopped'}`,
      { parse_mode: "Markdown" }
    );

  } catch (err) {
    console.error("Error autoupdate command:", err);
    ctx.reply("❌ Terjadi error pada command autoupdate.");
  }
});

// ===== AUTO START WHEN BOT STARTS =====
// Auto start when bot starts - no admin command needed
setTimeout(() => {
  console.log("🚀 Auto starting price list updater on bot startup...");
  startAutoUpdatePriceList();
}, 5000); // Wait 5 seconds after bot starts

// Also ensure auto update starts when bot launches
setImmediate(() => {
  if (!updateInterval) {
    console.log("🔄 Initializing auto update system...");
    startAutoUpdatePriceList();
  }
});

// === CREATE QR DEPOSIT ===
async function createQRtrx(refId, nominal) {
  try {
    if (!API_KEY) throw new Error("API_KEY belum di-set di .env");
    const responsectr = await makeApiRequest("/deposit/create", {
      api_key: API_KEY,
      reff_id: refId,
      nominal: nominal,
      type: "ewallet",
      metode: "qrisfast",
    });

    console.log("Response Create QR:", responsectr);

    if (responsectr && responsectr.status === true && responsectr.data) {
      return responsectr.data;
    } else {
      throw new Error(responsectr?.message || "Gagal membuat QR Deposit");
    }
  } catch (err) {
    console.error("Error createQRtrx:", err.message);
    return null;
  }
}

// === CHECK PRODUCT STATUS FROM API ===
async function checkProductStatus(productCode) {
  try {
    if (!API_KEY) throw new Error("API_KEY belum di-set di .env");
    
    console.log(`🔍 Checking product status for: ${productCode}`);
    
    const response = await makeApiRequest("/layanan/price_list", {
      api_key: API_KEY,
      type: "prabayar"
    });

    if (response && response.status === true && response.data) {
      const product = response.data.find(p => p.code === productCode);
      if (product) {
        console.log(`📊 Product ${productCode} status: ${product.status}`);
        return {
          status: product.status,
          name: product.name,
          price: product.price,
          available: product.status === "available"
        };
      } else {
        return {
          status: "not_found",
          available: false
        };
      }
    } else {
      throw new Error("Failed to get product status from API");
    }
  } catch (err) {
    console.error("Error checkProductStatus:", err.message);
    return {
      status: "error",
      available: false,
      error: err.message
    };
  }
}

// === GENERATE UNIQUE REF ID ===
function generateUniqueRefId(userId, purpose = 'TRX') {
  const timestamp = Date.now();
  const random = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${purpose}-${userId}-${timestamp}-${random}`;
}

// === FORMAT PHONE NUMBER FOR EWALLET ===
function formatEwalletTarget(target, productCode) {
  // Convert to string if it's a number
  target = target.toString();
  
  // Check if this is an ewallet product
  const ewalletCodes = ['DANA', 'OVO', 'GOPAY', 'LINKAJA', 'SHOPEEPAY'];
  const isEwallet = ewalletCodes.some(code => productCode.toUpperCase().includes(code));
  
  if (isEwallet) {
    // Convert phone number format from 62xxx to 08xxx
    if (target.startsWith('62')) {
      return '0' + target.substring(2);
    }
    // If it starts with +62, convert to 08
    if (target.startsWith('+62')) {
      return '0' + target.substring(3);
    }
    // If it already starts with 08, keep as is
    if (target.startsWith('08')) {
      return target;
    }
  }
  
  // For non-ewallet or other formats, return as is
  return target;
}

// === CREATE TRANSAKSI WITH BETTER ERROR HANDLING ===
async function createTransaksi(service_code, customer_no, refId) {
  try {
    if (!API_KEY) throw new Error("API_KEY belum di-set di .env");
    
    console.log(`🔄 Creating transaction with refId: ${refId}`);
    
    // Format customer number for ewallet products
    const formattedCustomerNo = formatEwalletTarget(customer_no, service_code);
    console.log(`📞 Original target: ${customer_no}, Formatted target: ${formattedCustomerNo}`);
    
    const response = await makeApiRequest("/transaksi/create", {
      api_key: API_KEY,
      code: service_code,
      target: formattedCustomerNo, // Use formatted target
      reff_id: refId,
    });

    console.log("Response Create Transaksi:", response);

    if (response && response.status === true && response.data) {
      // Store the actual transaction ID from response
      const actualTrxId = response.data.id || response.data.trx_id || refId;
      console.log(`✅ Transaction created successfully. ID: ${actualTrxId}`);
      
      return {
        id: actualTrxId,
        refId: refId,
        status: response.data.status,
        message: response.message || "Transaksi berhasil dibuat",
        detail: response.data,
      };
    } else {
      // Handle specific error messages
      if (response?.message?.includes("multi")) {
        throw new Error("API tidak support transaksi multi. Gunakan ref ID yang berbeda.");
      }
      throw new Error(response?.message || "Gagal membuat transaksi");
    }
  } catch (err) {
    console.error("Error createTransaksi:", err.message);
    throw err; // Re-throw untuk handling di level atas
  }
}

// === STATUS TRANSAKSI WITH MULTIPLE ID ATTEMPTS ===
async function statusTransaksi(transactionId, refId = null) {
  try {
    if (!API_KEY) throw new Error("API_KEY belum di-set di .env");
    
    // Try with transaction ID first
    console.log(`🔍 Checking status for transaction ID: ${transactionId}`);
    
    let responsestatustrx = await makeApiRequest("/transaksi/status", {
      api_key: API_KEY,
      id: transactionId,
      type: "prabayar",
    });

    console.log("Response Status Transaksi (by ID):", responsestatustrx);

    // If not found and we have refId, try with refId
    if ((!responsestatustrx || responsestatustrx.status === false) && refId && refId !== transactionId) {
      console.log(`🔍 Trying with refId: ${refId}`);
      
      responsestatustrx = await makeApiRequest("/transaksi/status", {
        api_key: API_KEY,
        id: refId,
        type: "prabayar",
      });
      
      console.log("Response Status Transaksi (by RefID):", responsestatustrx);
    }

    // Try alternative endpoint if available
    if (!responsestatustrx || responsestatustrx.status === false) {
      console.log(`🔍 Trying alternative status check...`);
      
      responsestatustrx = await makeApiRequest("/status", {
        api_key: API_KEY,
        id: transactionId,
      });
      
      console.log("Response Status Transaksi (alternative):", responsestatustrx);
    }

    if (responsestatustrx && responsestatustrx.status === true && responsestatustrx.data) {
      return responsestatustrx.data;
    } else {
      throw new Error(responsestatustrx?.message || "Gagal cek status transaksi");
    }
  } catch (err) {
    console.error("Error statusTransaksi:", err.message);
    return null;
  }
}

// ===== WATCHER DEPOSIT INTERVAL (QRIS) =====
const qrisInterval = new Map();

function startDepositWatcherQRIS(ctx, depositId, userId, finalBalanceAmount) {
  if (qrisInterval.has(depositId)) {
    clearInterval(qrisInterval.get(depositId));
  }

  const interval = setInterval(async () => {
    await checkQRStatus(ctx, depositId, userId, finalBalanceAmount);
  }, 30 * 1000);

  setTimeout(() => {
    clearDepositWatcherQRIS(depositId);
    console.log(`🔄 Auto cleared QR watcher for ${depositId} after 20 minutes`);
  }, 20 * 60 * 1000);

  qrisInterval.set(depositId, interval);
}

function clearDepositWatcherQRIS(depositId) {
  if (qrisInterval.has(depositId)) {
    clearInterval(qrisInterval.get(depositId));
    qrisInterval.delete(depositId);
  }
}

// === CEK STATUS DEPOSIT ===
async function checkQRStatus(ctx, depositId, userId, finalBalanceAmount) {
  try {
    const user = userDatabase.get(userId);
    if (!user || !user.activeDeposit) {
      clearDepositWatcherQRIS(depositId);
      return;
    }

    const response = await makeApiRequest("/deposit/status", {
      api_key: API_KEY,
      id: depositId,
    });

    if (response && response.status === true && response.data) {
      const status = response.data.status;
      console.log(`🔍 Deposit ${depositId} status: ${status}`);

      if (status === "success") {
        clearDepositWatcherQRIS(depositId);

        if (user.activeDeposit.qrMessageId) {
          await safeDeleteMessage(ctx, userId, user.activeDeposit.qrMessageId);
        }

        user.balance = (user.balance || 0) + Number(finalBalanceAmount);
        user.activeDeposit = null;
        userDatabase.set(userId, user);

        logActivity(ctx, "DEPOSIT_SUCCESS", `Amount: Rp ${finalBalanceAmount.toLocaleString("id-ID")}`);

        await ctx.telegram.sendMessage(
          userId,
          `✅ *Deposit Berhasil!*\n\n` +
            `💰 Saldo bertambah: Rp ${finalBalanceAmount.toLocaleString("id-ID")}\n` +
            `🏦 Total Saldo: Rp ${user.balance.toLocaleString("id-ID")}`,
          { parse_mode: "Markdown" }
        );

        // === AUTO CREATE TRANSAKSI WITH IMPROVED HANDLING ===
        if (user.pendingServiceCode && user.pendingCustomerNo && user.pendingRefId) {
          let retryCount = 0;
          const maxRetries = 3;
          let transaksiSuccess = false;

          while (retryCount < maxRetries && !transaksiSuccess) {
            try {
              // Wait a bit before creating transaction
              await new Promise(resolve => setTimeout(resolve, 2000));
              
              // Generate new unique ref ID for each retry to avoid "multi transaction" error
              const newRefId = generateUniqueRefId(userId, 'TRX');
              console.log(`🔄 Attempt ${retryCount + 1}: Creating transaction with refId: ${newRefId}`);

              // Get product price for saldo deduction
              let products = [];
              try {
                const hargaFilePath = path.join(__dirname, "utils", "listharga.json");
                if (fs.existsSync(hargaFilePath)) {
                  products = JSON.parse(fs.readFileSync(hargaFilePath, "utf8"));
                }
              } catch (err) {
                console.error("Error reading listharga.json:", err);
              }

              const product = products.find((p) => p.code === user.pendingServiceCode);
              const productPrice = product ? Number(product.price) : 0;

              // Check if user has enough balance
              if (user.balance < productPrice) {
                await ctx.telegram.sendMessage(
                  userId,
                  `⚠️ *Saldo Tidak Cukup*\n\n` +
                    `💰 Saldo Anda: Rp ${user.balance.toLocaleString("id-ID")}\n` +
                    `🏷️ Harga Produk: Rp ${productPrice.toLocaleString("id-ID")}\n` +
                    `💸 Kekurangan: Rp ${(productPrice - user.balance).toLocaleString("id-ID")}`,
                  { parse_mode: "Markdown" }
                );
                break; // Exit retry loop
              }

              // Format target for ewallet products before creating transaction
              const formattedTarget = formatEwalletTarget(user.pendingCustomerNo, user.pendingServiceCode);
              console.log(`📞 Auto transaction - Original: ${user.pendingCustomerNo}, Formatted: ${formattedTarget}`);

              const transaksi = await createTransaksi(
                user.pendingServiceCode,
                formattedTarget, // Use formatted target
                newRefId
              );

              if (transaksi && transaksi.id) {
                // ✅ IMMEDIATELY DEDUCT BALANCE WHEN TRANSACTION PENDING
                user.balance = user.balance - productPrice;
                console.log(`💰 Saldo dikurangi: Rp ${productPrice.toLocaleString("id-ID")}, Sisa: Rp ${user.balance.toLocaleString("id-ID")}`);
                
                await ctx.telegram.sendMessage(
                  userId,
                  `🛒 *Transaksi Diproses!*\n\n` +
                    `📦 Produk: ${user.pendingServiceCode}\n` +
                    `👤 Target: ${user.pendingDisplayTarget || formattedTarget}\n` +
                    `🧾 Ref ID: ${newRefId}\n` +
                    `🆔 Trx ID: ${transaksi.id}\n\n` +
                    `⏳ Status: ${transaksi.status || "pending"}\n` +
                    `💰 Saldo Terpotong: Rp ${productPrice.toLocaleString("id-ID")}\n` +
                    `🏦 Sisa Saldo: Rp ${user.balance.toLocaleString("id-ID")}`,
                  { parse_mode: "Markdown" }
                );

                // Store both IDs for status checking
                user.activeTransactionId = transaksi.id;
                user.activeTransactionRefId = newRefId;
                user.activeTransactionPrice = productPrice; // Store for refund if failed
                userDatabase.set(userId, user);

                startTransaksiWatcher(ctx, userId, transaksi.id, newRefId);
                transaksiSuccess = true;

                // Log activity
                logActivity(ctx, "TRANSACTION_PENDING", `Product: ${user.pendingServiceCode}, Amount: Rp ${productPrice.toLocaleString("id-ID")}, Balance: Rp ${user.balance.toLocaleString("id-ID")}`);
              }
            } catch (trxErr) {
              retryCount++;
              console.error(`❌ Attempt ${retryCount} failed:`, trxErr.message);
              
              if (retryCount >= maxRetries) {
                await ctx.telegram.sendMessage(
                  userId,
                  `⚠️ *Gagal membuat transaksi setelah ${maxRetries} percobaan*\n\n` +
                    `Error: ${trxErr.message}\n\n` +
                    `Saldo Anda tidak dikurangi. Silakan coba beli produk secara manual dengan /buy`,
                  { parse_mode: "Markdown" }
                );
              } else {
                // Wait before retry
                await new Promise(resolve => setTimeout(resolve, 5000));
              }
            }
          }

          // Clean up pending data
          delete user.pendingServiceCode;
          delete user.pendingCustomerNo;
          delete user.pendingRefId;
          delete user.pendingDisplayTarget;
          userDatabase.set(userId, user);
        }
      } else if (["expired", "cancel", "failed"].includes(status)) {
        clearDepositWatcherQRIS(depositId);
        if (user.activeDeposit.qrMessageId) {
          await safeDeleteMessage(ctx, userId, user.activeDeposit.qrMessageId);
        }
        user.activeDeposit = null;
        userDatabase.set(userId, user);

        const statusMessage = {
          expired: "⏰ *Deposit Kedaluwarsa*\n\nWaktu pembayaran habis. Gunakan /buy untuk deposit baru.",
          cancel: "❌ *Deposit Dibatalkan*\n\nDeposit dibatalkan oleh sistem.",
          failed: "❌ *Deposit Gagal*\n\nTerjadi kesalahan saat pembayaran.",
        };

        await ctx.telegram.sendMessage(userId, statusMessage[status], { parse_mode: "Markdown" });
      }
    }
  } catch (error) {
    console.error("Check deposit status error:", error.message);
  }
}

// ===== WATCHER TRANSAKSI INTERVAL =====
const trxInterval = new Map();

function startTransaksiWatcher(ctx, userId, transactionId, refId) {
  const watcherId = transactionId || refId;
  
  if (trxInterval.has(watcherId)) {
    clearInterval(trxInterval.get(watcherId));
  }

  const interval = setInterval(async () => {
    await checkTransaksiStatus(ctx, userId, transactionId, refId);
  }, 30 * 1000);

  setTimeout(() => {
    clearTransaksiWatcher(watcherId);
    console.log(`🔄 Auto cleared transaksi watcher for ${watcherId} after 20 minutes`);
  }, 20 * 60 * 1000);

  trxInterval.set(watcherId, interval);
}

function clearTransaksiWatcher(watcherId) {
  if (trxInterval.has(watcherId)) {
    clearInterval(trxInterval.get(watcherId));
    trxInterval.delete(watcherId);
  }
}

// === CEK STATUS TRANSAKSI WITH IMPROVED ID HANDLING ===
async function checkTransaksiStatus(ctx, userId, transactionId, refId) {
  try {
    const trxData = await statusTransaksi(transactionId, refId);
    if (!trxData) {
      console.log(`⚠️ Transaction status not found for ID: ${transactionId}, RefID: ${refId}`);
      return;
    }

    const displayId = transactionId || refId;
    console.log(`🔍 Transaksi ${displayId} status: ${trxData.status}`);

    if (trxData.status === "success") {
      clearTransaksiWatcher(transactionId || refId);

      let products = [];
      try {
        const hargaFilePath = path.join(__dirname, "utils", "listharga.json");
        if (fs.existsSync(hargaFilePath)) {
          products = JSON.parse(fs.readFileSync(hargaFilePath, "utf8"));
        }
      } catch (err) {
        console.error("Error reading listharga.json:", err);
      }

      const product = products.find((p) => p.code === trxData.code);
      const productName = product ? product.name : "Produk tidak dikenal";

      let successMessage = `✅ *Transaksi Berhasil! (Invoice)*\n\n` +
        `🧾 *Ref ID:* ${refId || displayId}\n` +
        `🆔 *Trx ID:* ${trxData.id || transactionId}\n` +
        `📦 *Produk:* ${productName}\n` +
        `👤 *Target:* ${trxData.target || "-"}\n\n` +
        `💰 *Harga:* Rp ${Number(trxData.price).toLocaleString("id-ID")}\n` +
        `💬 *Status:* ${trxData.status}\n`;

      if (trxData.sn) {
        successMessage += `\n*Serial Number (SN):* ${trxData.sn}\n`;
      }

      await ctx.telegram.sendMessage(userId, successMessage, { parse_mode: "Markdown" });

      // Clean up user data
      const user = userDatabase.get(userId);
      if (user) {
        delete user.activeTransactionId;
        delete user.activeTransactionRefId;
        delete user.activeTransactionPrice; // Clean up stored price
        userDatabase.set(userId, user);
      }
      
    } else if (trxData.status === "failed") {
      clearTransaksiWatcher(transactionId || refId);

      // ✅ REFUND BALANCE IF TRANSACTION FAILED
      const user = userDatabase.get(userId);
      if (user && user.activeTransactionPrice) {
        user.balance = (user.balance || 0) + user.activeTransactionPrice;
        console.log(`💸 Refund saldo: Rp ${user.activeTransactionPrice.toLocaleString("id-ID")}, Total: Rp ${user.balance.toLocaleString("id-ID")}`);
        
        await ctx.telegram.sendMessage(
          userId,
          `❌ *Transaksi Gagal!*\n\n` +
            `🧾 Ref ID: ${refId || displayId}\n` +
            `🆔 Trx ID: ${trxData.id || transactionId}\n` +
            `📦 Produk: ${trxData.code || "-"}\n` +
            `👤 Target: ${trxData.target || "-"}\n\n` +
            `💬 Status: ${trxData.status}\n` +
            `ℹ️ ${trxData.message || "Tidak ada keterangan"}\n\n` +
            `💰 *Saldo Dikembalikan:* Rp ${user.activeTransactionPrice.toLocaleString("id-ID")}\n` +
            `🏦 *Total Saldo:* Rp ${user.balance.toLocaleString("id-ID")}`,
          { parse_mode: "Markdown" }
        );

        // Log refund activity
        logActivity(ctx, "TRANSACTION_REFUND", `Amount: Rp ${user.activeTransactionPrice.toLocaleString("id-ID")}, Balance: Rp ${user.balance.toLocaleString("id-ID")}`);
      } else {
        await ctx.telegram.sendMessage(
          userId,
          `❌ *Transaksi Gagal!*\n\n` +
            `🧾 Ref ID: ${refId || displayId}\n` +
            `🆔 Trx ID: ${trxData.id || transactionId}\n` +
            `📦 Produk: ${trxData.code || "-"}\n` +
            `👤 Target: ${trxData.target || "-"}\n\n` +
            `💬 Status: ${trxData.status}\n` +
            `ℹ️ ${trxData.message || "Tidak ada keterangan"}`,
          { parse_mode: "Markdown" }
        );
      }

      // Clean up user data
      if (user) {
        delete user.activeTransactionId;
        delete user.activeTransactionRefId;
        delete user.activeTransactionPrice;
        userDatabase.set(userId, user);
      }
    }
  } catch (err) {
    console.error("Error checkTransaksiStatus:", err.message);
  }
}

// === COMMAND BUY ===
bot.command("buy", async (ctx) => {
  try {
    registerUser(ctx);

    const args = ctx.message.text.split(" ");
    if (args.length < 3) {
      return ctx.reply("⚠️ Format salah!\nGunakan: /buy <kodeitem> <target>");
    }

    const kodeitem = args[1].toUpperCase();
    const targetInput = args.slice(2).join(" ");
    const userId = ctx.from.id;

    // === CARI PRODUK ===
    let products;
    try {
      const hargaFilePath = path.join(__dirname, "utils", "listharga.json");
      if (!fs.existsSync(hargaFilePath)) {
        return ctx.reply("❌ List produk tidak ditemukan. Jalankan /listharga terlebih dahulu.");
      }
      products = JSON.parse(fs.readFileSync(hargaFilePath, "utf8"));
    } catch (err) {
      return ctx.reply("❌ Error membaca list produk.");
    }

    const product = products.find((p) => p.code === kodeitem);
    if (!product) {
      return ctx.reply("❌ Produk tidak ditemukan.");
    }

    // === CHECK PRODUCT STATUS FIRST ===
    if (product.status !== "available") {
      await ctx.reply(`🔍 *Mengecek Status Produk...*\n\n📦 Produk: ${product.name}`, { parse_mode: "Markdown" });
      
      const statusCheck = await checkProductStatus(kodeitem);
      
      if (!statusCheck.available) {
        let statusMessage = `❌ *Produk Tidak Tersedia*\n\n`;
        statusMessage += `📦 Produk: ${product.name}\n`;
        statusMessage += `💾 Status: ${statusCheck.status}\n\n`;
        
        if (statusCheck.status === "empty") {
          statusMessage += `📋 Produk sedang kosong/tidak tersedia dari provider.\n`;
          statusMessage += `⏰ Silakan coba lagi nanti atau pilih produk lain.`;
        } else if (statusCheck.status === "not_found") {
          statusMessage += `🚫 Produk tidak ditemukan di sistem.\n`;
          statusMessage += `💡 Pastikan kode produk benar atau pilih produk lain.`;
        } else if (statusCheck.status === "error") {
          statusMessage += `⚠️ Gagal mengecek status produk.\n`;
          statusMessage += `🔄 Silakan coba lagi dalam beberapa saat.`;
        } else {
          statusMessage += `⚠️ Produk tidak dapat diproses saat ini.\n`;
          statusMessage += `📞 Hubungi admin jika masalah berlanjut.`;
        }
        
        return ctx.reply(statusMessage, { parse_mode: "Markdown" });
      } else {
        // Product became available, update local data and continue
        product.status = "available";
        product.price = statusCheck.price;
        await ctx.reply(`✅ *Status Produk Updated!*\n\n📦 ${product.name} sekarang tersedia.`, { parse_mode: "Markdown" });
      }
    }

    // === PARSE ML/HOK TARGET ===
    let customerNo = targetInput;
    let displayTarget = targetInput;
    
    if (kodeitem.includes("ML") || kodeitem.includes("HOK")) {
      // Remove spaces and | for API call, but keep original for display
      customerNo = targetInput.replace(/\s*\|\s*/g, "").replace(/\s/g, "");
      displayTarget = targetInput; // Keep original format for display
      
      // Basic validation for ML/HOK format
      if (!/^\d+/.test(customerNo)) {
        const gameType = kodeitem.includes("ML") ? "MLBB" : "HOK";
        return ctx.reply(`⚠️ Format target ${gameType} salah!\nContoh: 123456789 | 1234 atau 1234567891234`);
      }
    } else {
      // For ewallet products, format the target number
      customerNo = formatEwalletTarget(targetInput, kodeitem);
      displayTarget = targetInput; // Keep original for display
      
      console.log(`📞 Buy command - Original target: ${targetInput}, Formatted target: ${customerNo}`);
    }

    // === HITUNG FEE & TOTAL ===
    const basePrice = Number(product.price) || 0;
    const fee = Math.floor((basePrice * TAX_PERCENTAGE) / 100) + TAX_FIXED;
    const totalAmount = basePrice + fee;

    if (isNaN(basePrice) || basePrice <= 0) {
      return ctx.reply("❌ Harga produk tidak valid.");
    }

    if (totalAmount < MIN_DEPOSIT || totalAmount > MAX_DEPOSIT) {
      return ctx.reply(
        `❌ Nominal tidak valid. Min: Rp ${MIN_DEPOSIT.toLocaleString("id-ID")}, Max: Rp ${MAX_DEPOSIT.toLocaleString("id-ID")}`
      );
    }

    // === CEK DEPOSIT AKTIF ===
    const user = userDatabase.get(userId) || { activeDeposit: null, balance: 0 };
    if (user.activeDeposit) {
      return ctx.reply("⚠️ Anda sudah memiliki deposit aktif. Mohon selesaikan pembayaran sebelumnya atau tunggu hingga kedaluwarsa.");
    }

    // === SIMPAN DATA PEMBELIAN SEMENTARA ===
    const tempBuyData = {
      productCode: product.code,
      productName: product.name,
      customerNo: customerNo,
      displayTarget: displayTarget,
      basePrice: basePrice,
      fee: fee,
      totalAmount: totalAmount
    };
    
    // Simpan data sementara ke database user
    user.tempBuyData = tempBuyData;
    userDatabase.set(userId, user);

    // === TAMPILKAN PILIHAN METODE PEMBAYARAN ===
    const keyboard = {
      inline_keyboard: [
        [
          { 
            text: "💳 QRIS Payment", 
            callback_data: `payment_qris_${userId}` 
          }
        ],
        [
          { 
            text: "💰 Saldo Akun", 
            callback_data: `payment_balance_${userId}` 
          }
        ]
      ]
    };

    const summaryMessage = `🛒 *RINGKASAN PEMBELIAN*\n\n` +
      `📦 Produk: ${product.name}\n` +
      `👤 Target: ${displayTarget}\n` +
      `💰 Harga: Rp ${basePrice.toLocaleString("id-ID")}\n` +
      `💸 Fee: Rp ${fee.toLocaleString("id-ID")}\n` +
      `💳 Total: Rp ${totalAmount.toLocaleString("id-ID")}\n\n` +
      `💼 Saldo Anda: Rp ${user.balance.toLocaleString("id-ID")}\n\n` +
      `🏦 *Pilih Metode Pembayaran:*`;

    await ctx.reply(summaryMessage, {
      parse_mode: "Markdown",
      reply_markup: keyboard
    });

  } catch (err) {
    console.error("Error command /buy:", err.message);
    ctx.reply("⚠️ Terjadi kesalahan saat memproses pembelian.");
  }
});

// === CALLBACK HANDLER UNTUK METODE PEMBAYARAN ===
bot.action(/^payment_(qris|balance)_(\d+)$/, async (ctx) => {
  try {
    const paymentMethod = ctx.match[1]; // 'qris' or 'balance'
    const requestUserId = parseInt(ctx.match[2]);
    const currentUserId = ctx.from.id;

    // Validasi user yang menekan tombol
    if (currentUserId !== requestUserId) {
      return ctx.answerCbQuery("❌ Ini bukan pesanan Anda!", { show_alert: true });
    }

    const user = userDatabase.get(currentUserId);
    if (!user || !user.tempBuyData) {
      await ctx.answerCbQuery("❌ Data pembelian tidak ditemukan atau sudah kedaluwarsa!");
      return ctx.editMessageText("❌ Sesi pembelian telah berakhir. Silakan gunakan /buy lagi.");
    }

    const buyData = user.tempBuyData;

    if (paymentMethod === 'balance') {
      // === PEMBAYARAN DENGAN SALDO ===
      await ctx.answerCbQuery("💰 Memproses pembayaran dengan saldo...");
      
      // Untuk saldo akun, hanya gunakan basePrice tanpa fee
      if (user.balance < buyData.basePrice) {
        const kekurangan = buyData.basePrice - user.balance;
        await ctx.editMessageText(
          `❌ *Saldo Tidak Cukup*\n\n` +
          `💰 Saldo Anda: Rp ${user.balance.toLocaleString("id-ID")}\n` +
          `💳 Harga Produk: Rp ${buyData.basePrice.toLocaleString("id-ID")}\n` +
          `💸 Kekurangan: Rp ${kekurangan.toLocaleString("id-ID")}\n\n` +
          `💡 Silakan deposit saldo terlebih dahulu atau gunakan QRIS.`,
          { parse_mode: "Markdown" }
        );
        
        // Hapus data sementara
        delete user.tempBuyData;
        userDatabase.set(currentUserId, user);
        return;
      }

      // Generate ref ID untuk transaksi
      const refId = generateUniqueRefId(currentUserId, 'TRX');
      
      // Kurangi saldo dengan basePrice saja (tanpa fee)
      user.balance = user.balance - buyData.basePrice;
      
      try {
        // Buat transaksi
        const transaksi = await createTransaksi(
          buyData.productCode,
          buyData.customerNo,
          refId
        );

        if (transaksi && transaksi.id) {
          await ctx.editMessageText(
            `🛒 *Transaksi Diproses!*\n\n` +
            `📦 Produk: ${buyData.productName}\n` +
            `👤 Target: ${buyData.displayTarget}\n` +
            `🧾 Ref ID: ${refId}\n` +
            `🆔 Trx ID: ${transaksi.id}\n\n` +
            `⏳ Status: ${transaksi.status || "pending"}\n` +
            `💰 Saldo Terpotong: Rp ${buyData.basePrice.toLocaleString("id-ID")}\n` +
            `🏦 Sisa Saldo: Rp ${user.balance.toLocaleString("id-ID")}`,
            { parse_mode: "Markdown" }
          );

          // Simpan data transaksi aktif
          user.activeTransactionId = transaksi.id;
          user.activeTransactionRefId = refId;
          user.activeTransactionPrice = buyData.basePrice; // Simpan basePrice untuk refund
          
          // Hapus data sementara
          delete user.tempBuyData;
          userDatabase.set(currentUserId, user);

          // Start watcher
          startTransaksiWatcher(ctx, currentUserId, transaksi.id, refId);
          
          // Log activity
          logActivity(ctx, "TRANSACTION_BALANCE", `Product: ${buyData.productCode}, Amount: Rp ${buyData.basePrice.toLocaleString("id-ID")}, Balance: Rp ${user.balance.toLocaleString("id-ID")}`);
        }
      } catch (trxErr) {
        // Kembalikan saldo jika gagal buat transaksi (basePrice saja)
        user.balance = user.balance + buyData.basePrice;
        userDatabase.set(currentUserId, user);
        
        await ctx.editMessageText(
          `❌ *Gagal Membuat Transaksi*\n\n` +
          `Error: ${trxErr.message}\n\n` +
          `💰 Saldo dikembalikan: Rp ${buyData.basePrice.toLocaleString("id-ID")}\n` +
          `🏦 Total Saldo: Rp ${user.balance.toLocaleString("id-ID")}`,
          { parse_mode: "Markdown" }
        );
        
        // Hapus data sementara
        delete user.tempBuyData;
        userDatabase.set(currentUserId, user);
      }

    } else if (paymentMethod === 'qris') {
      // === PEMBAYARAN DENGAN QRIS ===
      await ctx.answerCbQuery("💳 Membuat QR pembayaran...");
      
      // Generate ref ID untuk deposit
      const refId = generateUniqueRefId(currentUserId, 'DEP');
      
      // Buat QR deposit
      const qrData = await createQRtrx(refId, buyData.totalAmount);
      if (!qrData || !qrData.qr_string) {
        await ctx.editMessageText("❌ Gagal membuat QR untuk pembayaran.");
        return;
      }

      let qrBuffer;
      try {
        qrBuffer = await QRCode.toBuffer(qrData.qr_string, {
          width: 400,
          margin: 2,
          errorCorrectionLevel: "H",
        });
      } catch (err) {
        await ctx.editMessageText("❌ Gagal membuat gambar QR.");
        return;
      }

      // Hapus pesan sebelumnya dan kirim QR baru
      await ctx.deleteMessage();
      
      const invoiceMessage = await ctx.replyWithPhoto(
        { source: qrBuffer },
        {
          caption: `🧾 *INVOICE QR PEMBAYARAN*\n\n` +
            `📦 Produk: ${buyData.productName}\n` +
            `👤 Target: ${buyData.displayTarget}\n` +
            `💰 Harga: Rp ${buyData.basePrice.toLocaleString("id-ID")}\n` +
            `💸 Fee: Rp ${buyData.fee.toLocaleString("id-ID")}\n` +
            `💳 Total Bayar: Rp ${buyData.totalAmount.toLocaleString("id-ID")}\n\n` +
            `⚡ Scan QR untuk melakukan pembayaran.\n` +
            `⏰ Berlaku selama 15 menit\n\n` +
            `🔍 Deposit ID: ${qrData.id}\n` +
            `🧾 Ref ID: ${refId}`,
          parse_mode: "Markdown",
        }
      );

      // Simpan data deposit aktif dan pembelian
      user.activeDeposit = {
        id: qrData.id,
        amount: buyData.totalAmount,
        qrMessageId: invoiceMessage.message_id,
      };
      user.pendingServiceCode = buyData.productCode;
      user.pendingCustomerNo = buyData.customerNo;
      user.pendingRefId = refId;
      user.pendingDisplayTarget = buyData.displayTarget;
      
      // Hapus data sementara
      delete user.tempBuyData;
      userDatabase.set(currentUserId, user);

      // Start deposit watcher
      startDepositWatcherQRIS(ctx, qrData.id, currentUserId, buyData.basePrice);
    }

  } catch (err) {
    console.error("Error payment callback:", err.message);
    await ctx.answerCbQuery("❌ Terjadi kesalahan saat memproses pembayaran!");
  }
});

// ========== GLOBAL ERROR HANDLER ==========
bot.catch((err, ctx) => {
  console.error(`❌ Error di update dari ${ctx.from?.id}:`, err);

  ctx.reply(
    "⚠️ Terjadi kesalahan sistem. Silakan coba lagi atau hubungi admin.",
    { parse_mode: "Markdown" }
  ).catch(() => {});
});

// ========== BOT LAUNCH ==========
bot.launch({
  allowedUpdates: ['message', 'callback_query']
}).then(() => {
  console.log('✅ Bot successfully started!');
  console.log(`🚀 Bot is now running and ready to serve users`);
  console.log(`📅 Started at: ${formatWIB()}`);
}).catch((error) => {
  console.error('❌ Failed to start bot:', error);
  process.exit(1);
});

// Enable graceful stop
process.once('SIGINT', () => {
  console.log('\n🛑 Received SIGINT, stopping bot gracefully...');
  saveUserData();
  bot.stop('SIGINT');
});

process.once('SIGTERM', () => {
  console.log('\n🛑 Received SIGTERM, stopping bot gracefully...');
  saveUserData();
  bot.stop('SIGTERM');
});

console.log('💾 Auto-save enabled: User data will be saved every 5 minutes');
console.log('🔄 Bot is ready to handle updates...');