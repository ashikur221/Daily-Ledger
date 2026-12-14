import { v4 as uuidv4 } from 'uuid';
import db, { getScopedRecords } from '../db/localDb';
import { getActiveUserId } from '../services/syncService';
import { isUsableUserId, normalizeUserId, stampOwnership } from '../db/userScope';

const NOTIF_SETTINGS_KEY = 'daily_ledger_smart_notifs';

export const NOTIFICATION_TYPE_META = {
  budget_alert: { label: 'Budget Alert', color: '#f59e0b', bg: 'rgba(245, 158, 11, 0.14)' },
  category_insight: { label: 'Category Insight', color: '#fb7185', bg: 'rgba(251, 113, 133, 0.14)' },
  income_tip: { label: 'Income Boost', color: '#34d399', bg: 'rgba(52, 211, 153, 0.14)' },
  wealth_tip: { label: 'Wealth Tip', color: '#38bdf8', bg: 'rgba(56, 189, 248, 0.14)' },
  daily_checkin: { label: 'Daily Check-in', color: '#a78bfa', bg: 'rgba(167, 139, 250, 0.14)' },
  large_expense: { label: 'Expense Alert', color: '#f97316', bg: 'rgba(249, 115, 22, 0.14)' },
  general: { label: 'Smart Alert', color: '#94a3b8', bg: 'rgba(148, 163, 184, 0.14)' },
};

export function getNotificationTypeMeta(type) {
  return NOTIFICATION_TYPE_META[type] || NOTIFICATION_TYPE_META.general;
}

function emitNotificationsUpdated() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('daily_ledger:notifications_updated'));
  }
}

export function getLocalDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getNotificationSettings() {
  try {
    const raw = localStorage.getItem(NOTIF_SETTINGS_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return {
    enabled: false,
    date: '',
    sentSlots: [],
    lastSentAt: 0,
  };
}

export function saveNotificationSettings(settings) {
  try {
    localStorage.setItem(NOTIF_SETTINGS_KEY, JSON.stringify(settings));
  } catch {}
}

function pickTxSnapshot(tx) {
  if (!tx) return null;
  return {
    localId: tx.localId,
    note: tx.note || 'Expense',
    amount: Number(tx.amount) || 0,
    category: tx.category || 'General',
    account: tx.account || 'Cash in Hand',
    date: tx.date ? new Date(tx.date).toISOString() : null,
    type: tx.type || 'expense',
  };
}

/**
 * Generates up to 5 personalized, catchy Bangla coaching notifications
 * grounded in the user's real IndexedDB transactions and monthly budget,
 * enriched with notification type and related transaction metadata.
 */
export async function buildPersonalizedNotifications() {
  const txs = await getScopedRecords('transactions', getActiveUserId());
  const expenses = txs.filter((t) => t.type === 'expense' && t.category !== 'Banking');
  const incomes = txs.filter((t) => t.type === 'income' && t.category !== 'Banking');

  const now = new Date();
  const curY = now.getFullYear();
  const curM = now.getMonth();

  let monthExpense = 0;
  let monthIncome = 0;
  const catTotals = {};
  const catTopTx = {};
  let highestMonthExpenseTx = null;

  expenses.forEach((e) => {
    const d = new Date(e.date);
    if (isNaN(d.getTime())) return;
    if (d.getFullYear() === curY && d.getMonth() === curM) {
      const amt = Number(e.amount) || 0;
      monthExpense += amt;
      const cat = e.category && e.category !== 'General' ? e.category : 'General';
      catTotals[cat] = (catTotals[cat] || 0) + amt;

      if (!catTopTx[cat] || amt > (Number(catTopTx[cat].amount) || 0)) {
        catTopTx[cat] = e;
      }
      if (!highestMonthExpenseTx || amt > (Number(highestMonthExpenseTx.amount) || 0)) {
        highestMonthExpenseTx = e;
      }
    }
  });

  const sortedExpenses = [...expenses].sort(
    (a, b) => new Date(b.clientUpdatedAt || b.createdAt || b.date) - new Date(a.clientUpdatedAt || a.createdAt || a.date)
  );
  const latestExpenseTx = sortedExpenses[0] || null;

  incomes.forEach((i) => {
    const d = new Date(i.date);
    if (isNaN(d.getTime())) return;
    if (d.getFullYear() === curY && d.getMonth() === curM) {
      monthIncome += Number(i.amount) || 0;
    }
  });

  const budget = parseFloat(localStorage.getItem('daily_ledger_monthly_budget') || '12000') || 12000;
  const budgetPct = budget > 0 ? Math.round((monthExpense / budget) * 100) : 0;
  const remainingBudget = Math.max(0, budget - monthExpense);
  const netCash = monthIncome - monthExpense;
  const topCat = Object.entries(catTotals).sort((a, b) => b[1] - a[1])[0];
  const topCatTx = topCat ? catTopTx[topCat[0]] : latestExpenseTx;

  const fmt = (n) => `৳${Number(n || 0).toLocaleString('en-US')}`;

  const notifications = [
    // Slot 0 (Morning): Income / Earn More Motivation
    monthIncome <= monthExpense
      ? {
          slotIndex: 0,
          type: 'income_tip',
          title: '💰 আরও আয় বাড়ানোর সময়!',
          body: `এই মাসে আপনার আয় ${fmt(monthIncome)} আর খরচ ${fmt(monthExpense)}। নতুন কোনো ইনকাম সোর্স বা ফ্রিল্যান্সিং থেকে আজই টাকা অ্যাড করার চেষ্টা করুন!`,
          relatedTransactionId: latestExpenseTx?.localId || null,
          relatedTransaction: pickTxSnapshot(latestExpenseTx),
        }
      : {
          slotIndex: 0,
          type: 'income_tip',
          title: '🚀 ইনকাম মোমেন্টাম ধরে রাখুন!',
          body: `দারুণ! এই মাসে আপনার নিট সেভিংস ${fmt(netCash)}। আরও একটু চেষ্টা করে আয়ের টার্গেট পরবর্তী লেভেলে নিয়ে যান!`,
          relatedTransactionId: latestExpenseTx?.localId || null,
          relatedTransaction: pickTxSnapshot(latestExpenseTx),
        },

    // Slot 1 (Midday): Top Category Trim Alert
    topCat
      ? {
          slotIndex: 1,
          type: 'category_insight',
          title: `🔥 ${topCat[0]}-এ খরচ একটু কমান!`,
          body: `এই মাসে সবচেয়ে বেশি ${fmt(topCat[1])} খরচ হয়েছে "${topCat[0]}"-এ। মাত্র ১০% কমালেই ${fmt(Math.round(topCat[1] * 0.1))} অতিরিক্ত সেভ হবে!`,
          relatedTransactionId: topCatTx?.localId || null,
          relatedTransaction: pickTxSnapshot(topCatTx),
        }
      : {
          slotIndex: 1,
          type: 'category_insight',
          title: '📊 স্মার্ট খরচের শুরু!',
          body: 'আজকের প্রতিটি ছোট খরচ লিখে রাখুন—মাস শেষে কোথায় টাকা বাঁচানো যায় তা সহজেই ধরতে পারবেন!',
          relatedTransactionId: latestExpenseTx?.localId || null,
          relatedTransaction: pickTxSnapshot(latestExpenseTx),
        },

    // Slot 2 (Afternoon): Budget Target Pacing
    budgetPct >= 80
      ? {
          slotIndex: 2,
          type: 'budget_alert',
          title: `⚡ বাজেট অ্যালার্ট (${budgetPct}% শেষ)!`,
          body: `আপনার ${fmt(budget)} মাসিক বাজেটের ${fmt(monthExpense)} খরচ হয়ে গেছে। বাকি ${fmt(remainingBudget)} দিয়ে মাসটা স্মার্টলি শেষ করুন!`,
          relatedTransactionId: highestMonthExpenseTx?.localId || null,
          relatedTransaction: pickTxSnapshot(highestMonthExpenseTx),
        }
      : {
          slotIndex: 2,
          type: 'budget_alert',
          title: `🎯 বাজেট কন্ট্রোলে আছে (${budgetPct}%)`,
          body: `মাসিক বাজেটের আরও ${fmt(remainingBudget)} বাকি! অপ্রয়োজনীয় খরচ এড়িয়ে চললে মাস শেষে বড় সঞ্চয় থাকবে।`,
          relatedTransactionId: highestMonthExpenseTx?.localId || null,
          relatedTransaction: pickTxSnapshot(highestMonthExpenseTx),
        },

    // Slot 3 (Evening): Wealth & Growth Nudge
    {
      slotIndex: 3,
      type: 'wealth_tip',
      title: '💎 আজকের টাকা, আগামীর সম্পদ!',
      body: 'প্রতিদিনের অপ্রয়োজনীয় খরচ থেকে মাত্র ৳100 বাঁচালে মাসে ৳3,000 জমে! আজই আপনার ইনকাম ও ব্যালেন্স আপডেট করুন।',
      relatedTransactionId: latestExpenseTx?.localId || null,
      relatedTransaction: pickTxSnapshot(latestExpenseTx),
    },

    // Slot 4 (Night): Daily Check-in Streak
    {
      slotIndex: 4,
      type: 'daily_checkin',
      title: '✨ রাতের ফাইনান্স চেক-ইন!',
      body: 'আজকের সব আয় ও খরচ Daily Ledger-এ যোগ করেছেন তো? নিয়মিত ট্র্যাকিং মানেই আর্থিক স্বাধীনতা!',
      relatedTransactionId: latestExpenseTx?.localId || null,
      relatedTransaction: pickTxSnapshot(latestExpenseTx),
    },
  ];

  return notifications;
}

/**
 * Persist a notification in IndexedDB (`db.notifications`), deduplicating by `dedupeKey` if provided.
 */
export async function saveNotificationRecord(input) {
  if (!input || !input.title) return null;

  // Fail closed: never persist an ownerless notification.
  const myUserId = normalizeUserId(getActiveUserId());
  if (!isUsableUserId(myUserId)) return null;

  if (input.dedupeKey) {
    try {
      const existing = await db.notifications
        .where('dedupeKey')
        .equals(input.dedupeKey)
        .filter((n) => n.userId === myUserId)
        .first();
      if (existing) {
        return existing;
      }
    } catch {}
  }

  const id = input.id || uuidv4();
  const record = stampOwnership({
    id,
    title: String(input.title),
    body: String(input.body || input.description || ''),
    type: input.type || 'general',
    isRead: input.isRead ? 1 : 0,
    readAt: input.isRead ? new Date().toISOString() : null,
    createdAt: input.createdAt || new Date().toISOString(),
    dedupeKey: input.dedupeKey || `manual-${id}`,
    relatedTransactionId: input.relatedTransactionId || null,
    relatedTransaction: input.relatedTransaction || null,
  }, myUserId);

  await db.notifications.put(record);
  emitNotificationsUpdated();
  return record;
}

export async function getAllNotifications() {
  const myUserId = normalizeUserId(getActiveUserId());
  if (!isUsableUserId(myUserId)) return [];
  try {
    const items = await db.notifications.where('userId').equals(myUserId).toArray();
    return items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  } catch {
    return [];
  }
}

export async function getUnreadCount() {
  const myUserId = normalizeUserId(getActiveUserId());
  if (!isUsableUserId(myUserId)) return 0;
  try {
    return await db.notifications.where('userId').equals(myUserId).filter((n) => !n.isRead).count();
  } catch {
    return 0;
  }
}

export async function getNotificationById(id) {
  if (!id) return null;
  const myUserId = normalizeUserId(getActiveUserId());
  if (!isUsableUserId(myUserId)) return null;
  try {
    const item = await db.notifications.get(id);
    return item && item.userId === myUserId ? item : null;
  } catch {
    return null;
  }
}

export async function markNotificationAsRead(id, isRead = true) {
  if (!id) return false;
  const myUserId = normalizeUserId(getActiveUserId());
  if (!isUsableUserId(myUserId)) return false;
  try {
    const item = await db.notifications.get(id);
    if (!item || item.userId !== myUserId) return false;
    await db.notifications.update(id, {
      isRead: isRead ? 1 : 0,
      readAt: isRead ? new Date().toISOString() : null,
    });
    emitNotificationsUpdated();
    return true;
  } catch {
    return false;
  }
}

export async function markAllNotificationsAsRead() {
  const myUserId = normalizeUserId(getActiveUserId());
  if (!isUsableUserId(myUserId)) return 0;
  try {
    const unread = await db.notifications
      .where('userId')
      .equals(myUserId)
      .filter((n) => !n.isRead)
      .toArray();
    if (unread.length === 0) return 0;
    const nowIso = new Date().toISOString();
    await db.notifications.bulkPut(
      unread.map((item) => ({ ...item, isRead: 1, readAt: nowIso }))
    );
    emitNotificationsUpdated();
    return unread.length;
  } catch {
    return 0;
  }
}

export async function deleteNotification(id) {
  if (!id) return false;
  const myUserId = normalizeUserId(getActiveUserId());
  if (!isUsableUserId(myUserId)) return false;
  try {
    const item = await db.notifications.get(id);
    if (!item || item.userId !== myUserId) return false;
    await db.notifications.delete(id);
    emitNotificationsUpdated();
    return true;
  } catch {
    return false;
  }
}

export async function clearAllNotifications() {
  const myUserId = normalizeUserId(getActiveUserId());
  if (!isUsableUserId(myUserId)) return false;
  try {
    // Delete only the active user's notifications; never touch other users' rows.
    const keys = await db.notifications.where('userId').equals(myUserId).primaryKeys();
    if (keys.length > 0) {
      await db.notifications.bulkDelete(keys);
    }
    emitNotificationsUpdated();
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensures at least one up-to-date deduplicated in-app smart alert exists when appropriate
 * (for example, a budget warning at >=80% or an initial daily digest on first launch).
 */
export async function syncSmartAlertTriggers() {
  try {
    const now = new Date();
    const todayKey = getLocalDateKey(now);
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const list = await buildPersonalizedNotifications();
    const myUserId = normalizeUserId(getActiveUserId());
    const totalCount = isUsableUserId(myUserId)
      ? await db.notifications.where('userId').equals(myUserId).count()
      : 0;

    if (totalCount === 0 && list.length > 0) {
      await saveNotificationRecord({
        ...list[1],
        dedupeKey: `daily-${todayKey}-welcome`,
      });
    }

    // Budget threshold alert (>= 80% or >= 100%)
    const budgetAlert = list[2];
    if (budgetAlert && (budgetAlert.title.includes('অ্যালার্ট') || budgetAlert.title.includes('80%'))) {
      await saveNotificationRecord({
        ...budgetAlert,
        dedupeKey: `budget-threshold-${monthKey}-${todayKey}`,
      });
    }
  } catch {}
}

/**
 * Displays a notification using ServiceWorkerRegistration (best for Mobile PWA / System Tray click)
 * or fallback Web Notification API, while persisting the record in IndexedDB so deep linking works.
 */
export async function showNativeNotification(payload, opts = {}) {
  const { title, body, type = 'general', dedupeKey = null, relatedTransactionId = null, relatedTransaction = null } = payload || {};
  if (!title) return false;

  // Persist first so notificationId exists immediately for tray click deep-linking
  let saved = null;
  if (opts.persist !== false) {
    saved = await saveNotificationRecord({
      title,
      body,
      type,
      dedupeKey,
      relatedTransactionId,
      relatedTransaction,
    });
  }

  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (Notification.permission !== 'granted') return false;

  const notificationId = saved?.id || payload?.id || '';
  const targetUrl = notificationId
    ? `/notifications?id=${encodeURIComponent(notificationId)}`
    : '/notifications';

  const options = {
    body,
    icon: '/icon-512.png',
    badge: '/favicon.png',
    tag: saved?.dedupeKey || `daily-ledger-insight-${Date.now()}`,
    renotify: true,
    data: {
      notificationId,
      url: targetUrl,
      type,
      relatedTransactionId,
    },
  };

  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(title, options);
        return true;
      }
    }
    const notif = new Notification(title, options);
    notif.onclick = () => {
      try {
        window.focus();
      } catch {}
      notif.close();
      window.dispatchEvent(
        new CustomEvent('daily_ledger:open_notification', {
          detail: { notificationId, url: targetUrl },
        })
      );
    };
    return true;
  } catch {
    return false;
  }
}

/**
 * Requests permission and enables 4–5 daily budget insight notifications.
 */
export async function enableSmartNotifications() {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    throw new Error('This browser does not support notifications.');
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('Notification permission was denied.');
  }

  const todayStr = getLocalDateKey();
  const state = getNotificationSettings();
  saveNotificationSettings({
    ...state,
    enabled: true,
    date: state.date || todayStr,
  });

  // Immediately send a welcome coaching notification
  const list = await buildPersonalizedNotifications();
  await showNativeNotification({
    ...list[0],
    dedupeKey: `smart-enable-${todayStr}`,
  });
  return true;
}

export function disableSmartNotifications() {
  const state = getNotificationSettings();
  saveNotificationSettings({
    ...state,
    enabled: false,
  });
}

/**
 * Checks if a scheduled daily notification slot (9 AM, 1 PM, 4 PM, 7 PM, 9:30 PM)
 * is due and sends at most 1 notification per check (up to 5/day).
 */
export async function checkAndDispatchDailyNotification() {
  await syncSmartAlertTriggers();

  const state = getNotificationSettings();
  if (!state.enabled) return false;
  if (typeof window === 'undefined' || !('Notification' in window) || Notification.permission !== 'granted') {
    return false;
  }

  const now = new Date();
  const todayStr = getLocalDateKey(now);
  const currentMinutes = now.getHours() * 60 + now.getMinutes();

  // Reset daily slots on a new day
  let sentSlots = state.date === todayStr && Array.isArray(state.sentSlots) ? [...state.sentSlots] : [];

  // 5 daily coaching slots: 9:00 AM, 1:00 PM, 4:00 PM, 7:00 PM, 9:30 PM
  const slotMinutes = [9 * 60, 13 * 60, 16 * 60, 19 * 60, 21 * 60 + 30];

  // Prevent firing multiple notifications within 45 minutes of each other
  if (Date.now() - (state.lastSentAt || 0) < 45 * 60 * 1000) {
    return false;
  }

  const dueSlotIndex = slotMinutes.findIndex(
    (mins, idx) => currentMinutes >= mins && !sentSlots.includes(idx)
  );

  if (dueSlotIndex === -1) return false;

  const list = await buildPersonalizedNotifications();
  const payload = list[dueSlotIndex % list.length];
  const ok = await showNativeNotification({
    ...payload,
    dedupeKey: `daily-${todayStr}-slot-${dueSlotIndex}`,
  });

  if (ok) {
    sentSlots.push(dueSlotIndex);
    saveNotificationSettings({
      enabled: true,
      date: todayStr,
      sentSlots,
      lastSentAt: Date.now(),
    });
  }
  return ok;
}

export function formatRelativeNotificationTime(iso) {
  if (!iso) return '';
  try {
    const diffMs = Date.now() - new Date(iso).getTime();
    const diffSec = Math.max(0, Math.floor(diffMs / 1000));
    if (diffSec < 60) return 'Just now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 7) return `${diffDay}d ago`;
    return new Date(iso).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return '';
  }
}

export function formatFullNotificationTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return '';
  }
}
