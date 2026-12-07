import type { ApiRequest, ApiResponse } from '../src/http.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { getConfig } from '../src/config.js';
import { InputError, parseSnapshot, resolveCsvReportDate, resolveReportDate, validDate } from '../src/report.js';
import { database, Store } from '../src/store.js';
import { Telegram, TelegramError, type TelegramUpdate } from '../src/telegram.js';
import { parseValinsArguments, parseValinsWorkbook } from '../src/valins.js';
import { mainMenu, parseMenuAction, valinsKind, visualUnspecMenu, type MenuAction } from '../src/menu.js';
import type { OutgoingMessage } from '../src/messages.js';
import { prepareReportPhoto } from '../src/report-photo.js';
import { UnspecApi, UnspecPendingError } from '../src/unspec-api.js';
import { parseBotCommand, reportDocumentKind } from '../src/message-policy.js';
import { fetchVisualHistory, historicalUnspecComparison, renderVisualPhotos, VISUAL_KEYS, visualRequestId } from '../src/unspec-visuals.js';

const HELP = [
  '📖 PANDUAN SINGKAT', '',
  'MEMBUAT LAPORAN',
  '1. Ketik /start atau /menu.',
   '2. UNSPEC: pilih branch, Cetak Semua, atau SULBAGSEL REPORT; data terbaru diambil dari API.',
   '   Cetak Branch: satu foto tabel SA/STO dengan caption laporan. Cetak Semua: 4 foto ber-caption.',
   '   Capture Dashboard: 7 gambar tren/performansi/IMJAS dengan caption dari data API dan histori.',
   '3. VALINS: pilih jenis VALINS, upload Excel sebagai dokumen, lalu pilih branch atau Cetak Semua.',
   '4. Upload CSV: pilih CSV / Arsip. Untuk file berikutnya, tekan Upload File Baru.',
   'Bot menunggu satu file yang sesuai selama 15 menit, dari pengguna dan chat/topic yang sama.', '',
  '📎 FORMAT FILE',
  '• UNSPEC: tidak wajib upload. CSV (.csv) tetap tersedia untuk arsip/koreksi.',
  '• VALINS ODP / DC: Excel (.xlsx), data di Sheet1.',
  '• Ukuran file maksimal 10 MB.', '',
  '📅 TANGGAL DATA',
  '• API UNSPEC: hari operasional 08.00 sampai 07.59 WITA keesokan hari.',
  '  Sebelum pukul 08.00, report dan acuan CLOSE HI tetap hari operasional kemarin.',
  '• CSV UNSPEC tanpa caption: tanggal data otomatis kemarin WITA.',
  '  Contoh: upload tanggal 27 → data tanggal 26 → pembanding tanggal 25.',
  '• Excel VALINS tanpa caption: tanggal arsip mengikuti tanggal upload WITA.',
  'Untuk tanggal lain, isi caption 2026-10-26 atau tanggal=2026-10-26 saat mengirim file.',
  'Anda boleh upload beberapa kali; file terakhir menjadi acuan tanggal tersebut.', '',
  '📈 PEMBANDING H-1',
  '• API UNSPEC: utamakan arsip hari operasional sebelumnya di bot; data API digunakan jika tanggal pembandingnya sesuai.',
  '• CSV UNSPEC: menggunakan data tanggal sebelumnya di chat yang sama.',
  '• VALINS: menggunakan nilai H-1 yang tersedia di Excel.', '',
  '🖨 CETAK ULANG',
  'Gunakan tombol Cetak Ulang atau Ganti Branch setelah laporan dicetak.',
  'Untuk memilih tanggal: /report 2026-10-26 atau /valins bone 2026-10-26.', '',
  '🖼 LAPORAN BERGAMBAR',
  'Reply/Balas pada pesan laporan bot, lalu kirim satu foto.',
  'Bot mengirim ulang foto dengan teks laporan sebagai caption, siap diteruskan.',
  'Jika teks terlalu panjang untuk caption, foto dan laporan lengkap dikirim sebagai dua pesan.'
].join('\n');

function verifySecret(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string') return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  const started = Date.now();
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }
  try {
    const config = getConfig();
    if (!verifySecret(req.headers['x-telegram-bot-api-secret-token'], config.webhookSecret)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    let update: TelegramUpdate;
    try { update = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) as TelegramUpdate; }
    catch { res.status(400).json({ error: 'Invalid JSON' }); return; }
    if (!update || !Number.isSafeInteger(update.update_id)) {
      res.status(400).json({ error: 'Invalid update' });
      return;
    }
    const callback = update.callback_query;
    const message = callback?.message ?? update.message;
    const actor = callback?.from ?? message?.from;
    if (!actor || actor.is_bot || !Number.isSafeInteger(actor.id) || !message || !Number.isSafeInteger(message.chat?.id) ||
        !Number.isSafeInteger(message.date) || !Number.isSafeInteger(message.message_id)) {
      res.status(200).json({ ok: true }); return;
    }
    // Join/leave/migration events are not user requests and must not trigger a reply
    // to a group that has just been removed or upgraded to a supergroup.
    if (!callback && !message.text && !message.document && !message.photo?.length) {
      res.status(200).json({ ok: true }); return;
    }
    const chatId = String(message.chat.id);
    const userId = String(actor.id);
    const threadId = message.message_thread_id ?? 0;
    const telegram = new Telegram(config.token);
    let callbackAction: MenuAction | null = null;
    let photoReport: OutgoingMessage[] | null = null;
    const commandInput = !callback && !message.photo?.length && !message.document ? parseBotCommand(message.text) : null;
    const documentKind = message.document ? reportDocumentKind(message.document.file_name) : null;
    if (callback) {
      try { callbackAction = parseMenuAction(callback.data ?? ''); }
      catch (error) { if (!(error instanceof InputError)) throw error;res.status(200).json({ ok: true });return; }
    } else if (message.photo?.length) {
      try { photoReport = prepareReportPhoto(message, config.token.split(':')[0]!); }
      catch (error) { if (!(error instanceof InputError)) throw error;res.status(200).json({ ok: true });return; }
    } else if (message.document) {
      if (!documentKind) { res.status(200).json({ ok: true });return; }
    } else if (!commandInput) {
      res.status(200).json({ ok: true });return;
    }
    if (commandInput?.target && commandInput.target !== await telegram.getUsername()) { res.status(200).json({ ok: true });return; }
    const store = new Store(database(config.databaseUrl));
    if (callback) {
       const fetching = callback.data === 'table:unspec:live' || callbackAction?.type === 'visual' || /^live:unspec:(BONE|KENDARI|MAKASSAR|PARE-PARE|SEMUA)$/.test(callback.data || '');
      await telegram.answerCallback(callback.id, fetching ? 'Mengambil data UNSPEC. Laporan akan dikirim otomatis setelah data siap.' : undefined);
    }
    let job = await store.getJob(update.update_id);
    let uploadKind: Awaited<ReturnType<Store['getUploadRequest']>> = null;
    if (!job && !callback && !photoReport && message.document) {
      uploadKind = await store.getUploadRequest(chatId, userId, threadId);
      const matches = uploadKind && (documentKind === 'csv' ? uploadKind === 'unspec' : uploadKind !== 'unspec');
      if (!matches) { res.status(200).json({ ok: true });return; }
    }
    if (!job) {
      try {
        if (callback) {
          const action = callbackAction!;
          if (action.type === 'visual-menu') await store.prepareMessages(update.update_id, chatId, [visualUnspecMenu()]);
          else if (action.type === 'live' || action.type === 'visual' || (action.type === 'table' && !action.date)) {
            const requestId = visualRequestId(config.token, update.update_id);
            const live = await new UnspecApi(config).latest(Math.max(1000, Math.min(42000, 45000 - (Date.now() - started))), requestId);
            if (action.type === 'visual') {
              const history = await fetchVisualHistory(config, live, requestId);
              await store.prepareMessages(update.update_id, chatId, await renderVisualPhotos(history, live, action.key === 'all' ? VISUAL_KEYS : [action.key]));
            } else if (action.type === 'table') await store.prepareLiveUnspec(update.update_id, chatId, userId, threadId, 'SEMUA', live, 'table');
            else {
              let historicalComparison = null;
              if (!live.previous) {
                try {
                  const history = await fetchVisualHistory(config, live, requestId);
                  historicalComparison = historicalUnspecComparison(history, live.date);
                } catch {
                  console.warn('Histori pembanding UNSPEC belum dapat dimuat.');
                }
              }
              await store.prepareLiveUnspec(update.update_id, chatId, userId, threadId, action.scope, { ...live, historicalComparison });
            }
          } else await store.prepareMenu(update.update_id, chatId, userId, threadId, action);
        } else if (message.photo?.length) {
          await store.prepareMessages(update.update_id, chatId, photoReport!);
        } else if (message.document) {
          const selectedKind = uploadKind!;
          const filename = message.document.file_name?.toLowerCase() ?? '';
          if (filename.endsWith('.xlsx')) {
            const reportDate = resolveReportDate(message.caption, message.date);
            if (selectedKind === 'unspec') { res.status(200).json({ ok: true });return; }
            const bytes = await telegram.downloadXlsx(message.document);
            const snapshot = await parseValinsWorkbook(bytes);
            const kind = selectedKind;
            await store.prepareValinsUpload(update.update_id, chatId, message.message_id, message.date, snapshot, reportDate,
              valinsKind(kind), 'PARE-PARE', { kind, userId, threadId });
          } else if (filename.endsWith('.csv')) {
            const reportDate = resolveCsvReportDate(message.caption, message.date);
            if (selectedKind !== 'unspec') { res.status(200).json({ ok: true });return; }
            const csv = await telegram.downloadCsv(message.document);
            const snapshot = parseSnapshot(csv, reportDate);
            await store.prepareUpload(update.update_id, chatId, message.message_id, message.date, snapshot, reportDate,
              'SEMUA', { kind: 'unspec', userId, threadId });
          } else {
            res.status(200).json({ ok: true });return;
          }
        } else {
          const { command, args } = commandInput!;
          const [date, ...extra] = args;
          let menu: MenuAction | null = null;
          if (command === '/start' || command === '/menu') menu = { type: 'main' };
          else if (command === '/unspec') menu = { type: 'kind', kind: 'unspec' };
          else if (!date && (command === '/valins' || command === '/valins_visit' || command === '/valins_dc')) {
            menu = { type: 'kind', kind: command === '/valins_visit' ? 'valins_visit' : command === '/valins_dc' ? 'valins_dc' : 'valins_all' };
          }
          if (menu) {
            await store.prepareMenu(update.update_id, chatId, userId, threadId, menu);
          } else {
            let messages: OutgoingMessage[];
            if (command === '/valins' || command === '/valins_visit' || command === '/valins_dc') {
              const options = parseValinsArguments([date, ...extra].filter((value): value is string => Boolean(value)));
              const kind = command === '/valins_visit' ? 'visit' : command === '/valins_dc' ? 'dc' : 'all';
              messages = await store.valinsReport(chatId, kind, options.scope, options.date);
            } else if (command === '/report') {
              if (extra.length || (date && !validDate(date))) throw new InputError('Gunakan /report atau /report YYYY-MM-DD dengan tanggal yang valid.');
              const preference = await store.getPreference(chatId, userId, threadId);
              messages = await store.report(chatId, date ?? preference?.date ?? undefined, preference?.kind === 'unspec' && preference.scope ? preference.scope : 'SEMUA');
            } else if (command === '/help') {
              messages = [HELP, mainMenu()];
            } else { res.status(200).json({ ok: true });return; }
            await store.prepareMessages(update.update_id, chatId, messages);
          }
        }
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        await store.prepareMessages(update.update_id, chatId, [`❌ ${error.message}`]);
      }
      job = await store.getJob(update.update_id);
    }
    if (!job) throw new Error('Job belum tersedia.');
    if (job.delivered >= job.messages.length) { res.status(200).json({ ok: true }); return; }
    const owner = randomUUID();
    const claimed = await store.claim(update.update_id, owner);
    if (!claimed) { res.status(503).json({ error: 'Update sedang diproses, coba ulang.' }); return; }
    let permanentFailure = false;
    try {
      for (let index = claimed.delivered; index < claimed.messages.length; index++) {
        // Stop before Vercel's time limit; Telegram can retry and resume unsent messages.
        if (Date.now() - started > 45000) {
          res.status(503).json({ error: 'Pemrosesan akan dilanjutkan.' });
          return;
        }
        try {
          await telegram.send(chatId, claimed.messages[index]!, message.message_thread_id);
        } catch (error) {
          if (!(error instanceof TelegramError) || ![400, 403, 404].includes(error.code)) throw error;
          const reason = error.migrateToChatId ? 'group_migrated' : `telegram_${error.code}`;
          await store.fail(update.update_id, owner, error.code, reason);
          console.error(`Pengiriman dihentikan: ${reason}.`);
          permanentFailure = true;
          break;
        }
        await store.advance(update.update_id, owner, index + 1, index + 1 === claimed.messages.length);
        // Telegram limits consecutive messages to the same chat.
        if (index + 1 < claimed.messages.length) await new Promise(resolve => setTimeout(resolve, 1100));
      }
    } finally {
      await store.release(update.update_id, owner);
    }
    res.status(200).json({ ok: true, ...(permanentFailure ? { delivery_failed: true } : {}) });
  } catch (error) {
    if (error instanceof UnspecPendingError) {
      res.setHeader('Retry-After', '3');
      res.status(503).json({ error: 'Data UNSPEC sedang disiapkan. Pengiriman akan dilanjutkan otomatis.' });
      return;
    }
    // Never log raw CSV, customer records, database URLs, or fetch errors containing the bot token.
    console.error('Webhook gagal:', error instanceof TelegramError ? error.message : 'Kesalahan konfigurasi, database, atau pemrosesan.');
    if (error instanceof TelegramError && error.retryAfter) res.setHeader('Retry-After', String(error.retryAfter));
    res.status(503).json({ error: 'Pemrosesan gagal sementara. Telegram akan mencoba ulang.' });
  }
}
