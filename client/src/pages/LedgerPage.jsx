import React, { useState, useEffect, useMemo } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { Receipt, Search, X, Copy, Share2, Tag, Download, FileText, BarChart3, Plus } from 'lucide-react';
import { ICON_STROKE } from '../components/AppIcons';
import db, { getScopedRecords } from '../db/localDb';
import api from '../services/api';
import { queueSync, getActiveUserId } from '../services/syncService';
import { stampOwnership, preserveOwnership } from '../db/userScope';
import { adjustAccountBalance, getAllAccounts } from '../services/accountService';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useConfirm } from '../context/ConfirmContext';
import TransactionRow, { formatDateGroupHeading } from '../components/TransactionRow';
import AdvancedDateFilter from '../components/AdvancedDateFilter';
import {
  resolveDateRange,
  isExpenseInDateRange,
  getExpenseDateKey,
  localTodayKey,
} from '../utils/dateFilters';
import { sumMoney } from '../utils/money';
import { exportExpensesToCSV, exportExpensesToPDF } from '../utils/expenseExport';

const EXPENSE_CATEGORIES = [
  { value: 'Food & drinks', label: 'Food & Drinks' },
  { value: 'Transport', label: 'Transport / Fare' },
  { value: 'Phone & communication', label: 'Phone & Internet' },
  { value: 'Health', label: 'Health & Medicine' },
  { value: 'Personal care', label: 'Personal Care' },
  { value: 'Clothing', label: 'Clothing' },
  { value: 'Study & supplies', label: 'Study & Supplies' },
  { value: 'Housing', label: 'Housing & Rent' },
  { value: 'Laundry & household', label: 'Household & Utilities' },
  { value: 'General', label: 'General / Other' },
];

function matchesExpenseCategory(txCategory, selectedCategory) {
  if (!selectedCategory || selectedCategory === 'all') return true;
  const txCat = (txCategory || 'General').trim();
  const catOption = EXPENSE_CATEGORIES.find((c) => c.value === selectedCategory);
  const matchValue = txCat.toLowerCase() === selectedCategory.toLowerCase();
  const matchLabel = catOption && txCat.toLowerCase() === catOption.label.toLowerCase();
  const prefix = selectedCategory.toLowerCase().split('&')[0].trim();
  const matchPartial =
    selectedCategory.toLowerCase().startsWith(txCat.toLowerCase()) ||
    (prefix && txCat.toLowerCase().startsWith(prefix));
  return Boolean(matchValue || matchLabel || matchPartial);
}

export default function LedgerPage({ initialType = '' }) {
  const { isOnline, refreshPendingCount } = useAuth();
  const toast = useToast();
  const { confirm } = useConfirm();

  const [transactions, setTransactions] = useState([]);
  const [loading, setLoading] = useState(true);

  // Search, category, and advanced date filter state
  const [searchInput, setSearchInput] = useState('');
  const [activeSearch, setActiveSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [datePreset, setDatePreset] = useState('all');
  const [customStartDate, setCustomStartDate] = useState('');
  const [customEndDate, setCustomEndDate] = useState('');

  // Date Range Share state
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [shareText, setShareText] = useState('');
  const [shareStatus, setShareStatus] = useState('');

  // Modal / Form state for Add / Edit
  const [availableAccounts, setAvailableAccounts] = useState([]);
  const [showModal, setShowModal] = useState(false);
  const [editTx, setEditTx] = useState(null);
  // Phase 5A: guard against duplicate submits from repeated clicks/Enter.
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [form, setForm] = useState({
    title: '',
    amount: '',
    category: 'Food',
    account: 'Cash in Hand',
    date: localTodayKey(),
  });

  // Track which date accordions are open (default all or first 5 open)
  const [openDates, setOpenDates] = useState({});

  // Virtualization / Infinite Scroll: number of day groups to render
  const INITIAL_BATCH_SIZE = 15;
  const [visibleCount, setVisibleCount] = useState(INITIAL_BATCH_SIZE);
  const loadMoreRef = React.useRef(null);

  useEffect(() => {
    loadTransactions();

    const handleRemoteUpdate = () => {
      loadTransactions();
    };
    window.addEventListener('daily_ledger:data_updated', handleRemoteUpdate);
    return () => window.removeEventListener('daily_ledger:data_updated', handleRemoteUpdate);
  }, []);

  const loadTransactions = async () => {
    setLoading(true);
    try {
      // Load all non-deleted transactions for the active user from IndexedDB (C5)
      const local = await getScopedRecords('transactions', getActiveUserId());
      local.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
      setTransactions(local);

      // Load available accounts for the payment selector
      getAllAccounts().then((accs) => {
        setAvailableAccounts(accs);
      });

      // Set default date range for export (earliest to latest date)
      const expensesOnly = local.filter((t) => t.type === 'expense');
      if (expensesOnly.length > 0) {
        const dates = expensesOnly
          .map((t) => getExpenseDateKey(t.date))
          .sort();
        setFromDate(dates[0]);
        setToDate(dates[dates.length - 1]);
      }

      if (isOnline) {
        api.get('/transactions?limit=2000').then(async ({ data }) => {
          if (data && data.transactions) {
            await db.transactions.bulkPut(
              data.transactions.map((t) =>
                stampOwnership(
                  { ...t, synced: true, isDeleted: t.isDeleted ? 1 : 0 },
                  t.userId || getActiveUserId()
                )
              )
            );
            const updated = await getScopedRecords('transactions', getActiveUserId());
            updated.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
            setTransactions(updated);
          }
        }).catch(() => {});
      }
    } finally {
      setLoading(false);
    }
  };

  // Filter only expenses
  const allExpenses = useMemo(() => {
    return transactions.filter((t) => t.type === 'expense' && t.category !== 'Banking');
  }, [transactions]);

  // Overall metrics
  const totalExpenseAmount = useMemo(() => {
    return sumMoney(allExpenses.map((t) => t.amount));
  }, [allExpenses]);

  const uniqueRecordedDays = useMemo(() => {
    const daySet = new Set(
      allExpenses.map((t) => getExpenseDateKey(t.date)).filter(Boolean)
    );
    return daySet.size;
  }, [allExpenses]);

  // Active date range (inclusive, timezone-safe)
  const dateRange = useMemo(() => {
    return resolveDateRange(datePreset, customStartDate, customEndDate);
  }, [datePreset, customStartDate, customEndDate]);

  const effectiveSearch = (searchInput || activeSearch).trim();
  const hasActiveFilters = Boolean(
    effectiveSearch || selectedCategory !== 'all' || datePreset !== 'all'
  );

  // Category options merged from standard list + any custom categories in expenses
  const categoryOptions = useMemo(() => {
    const map = new Map();
    EXPENSE_CATEGORIES.forEach((c) => map.set(c.value.toLowerCase(), c));
    allExpenses.forEach((tx) => {
      const cat = (tx.category || '').trim();
      if (cat && !map.has(cat.toLowerCase())) {
        map.set(cat.toLowerCase(), { value: cat, label: cat });
      }
    });
    return Array.from(map.values());
  }, [allExpenses]);

  const categoryLabelMap = useMemo(() => {
    const map = new Map();
    categoryOptions.forEach((c) => map.set(c.value.toLowerCase(), c.label));
    return map;
  }, [categoryOptions]);

  // Combined filtering: Date + Category + Search text
  const filteredExpenses = useMemo(() => {
    if (!dateRange.isValid) return [];
    const q = effectiveSearch.toLowerCase();

    return allExpenses.filter((tx) => {
      if (!isExpenseInDateRange(tx.date, dateRange)) return false;
      const txCat = (tx.category || 'General').trim();
      if (!matchesExpenseCategory(txCat, selectedCategory)) return false;
      if (q) {
        const note = (tx.note || '').toLowerCase();
        const account = (tx.account || '').toLowerCase();
        const cat = txCat.toLowerCase();
        const catLabel = (categoryLabelMap.get(cat) || cat).toLowerCase();
        if (!note.includes(q) && !cat.includes(q) && !catLabel.includes(q) && !account.includes(q)) {
          return false;
        }
      }
      return true;
    });
  }, [allExpenses, dateRange, effectiveSearch, selectedCategory, categoryLabelMap]);

  const filteredTotal = useMemo(() => {
    return sumMoney(filteredExpenses.map((tx) => tx.amount));
  }, [filteredExpenses]);

  const filteredUniqueDays = useMemo(() => {
    const daySet = new Set(filteredExpenses.map((t) => getExpenseDateKey(t.date)).filter(Boolean));
    return daySet.size;
  }, [filteredExpenses]);

  // Dynamic category breakdown for active filtered expenses
  const categoryBreakdown = useMemo(() => {
    if (filteredExpenses.length === 0) return [];
    const totals = new Map();
    filteredExpenses.forEach((tx) => {
      const rawCat = (tx.category || 'General').trim();
      const label = categoryLabelMap.get(rawCat.toLowerCase()) || rawCat;
      const existing = totals.get(label) || { value: rawCat, label, amount: 0, count: 0 };
      existing.amount += Number(tx.amount) || 0;
      existing.count += 1;
      totals.set(label, existing);
    });
    const list = Array.from(totals.values()).sort((a, b) => b.amount - a.amount);
    return list.map((item) => ({
      ...item,
      percent: filteredTotal > 0 ? Math.max(1, Math.round((item.amount / filteredTotal) * 100)) : 0,
    }));
  }, [filteredExpenses, filteredTotal, categoryLabelMap]);

  // Filter summary metadata
  const searchResults = useMemo(() => {
    if (!hasActiveFilters) return null;
    const selectedCatLabel =
      selectedCategory !== 'all'
        ? categoryLabelMap.get(selectedCategory.toLowerCase()) || selectedCategory
        : null;
    const label = [
      effectiveSearch ? `"${effectiveSearch}"` : null,
      selectedCatLabel,
      datePreset !== 'all' ? dateRange.label : null,
    ]
      .filter(Boolean)
      .join(' · ');

    return {
      query: label || 'Filtered Expenses',
      count: filteredExpenses.length,
      total: filteredTotal,
      rangeText: dateRange.rangeText,
      isValidRange: dateRange.isValid,
      rangeError: dateRange.error,
    };
  }, [hasActiveFilters, effectiveSearch, selectedCategory, categoryLabelMap, datePreset, dateRange, filteredExpenses.length, filteredTotal]);

  // Group filtered expenses by Date
  const groupedByDate = useMemo(() => {
    const groups = {};

    filteredExpenses.forEach((tx) => {
      const dateKey = getExpenseDateKey(tx.date);
      if (!dateKey) return;

      if (!groups[dateKey]) {
        groups[dateKey] = {
          date: dateKey,
          items: [],
        };
      }
      groups[dateKey].items.push(tx);
    });

    // Sort items within each date group chronologically, newest first
    Object.values(groups).forEach((group) => {
      // Phase 5B: compute the daily total once after all items are collected.
      group.total = sumMoney(group.items.map((tx) => tx.amount));
      group.items.sort((a, b) => {
        const timeA = new Date(a.clientUpdatedAt || a.createdAt || a.date).getTime() || 0;
        const timeB = new Date(b.clientUpdatedAt || b.createdAt || b.date).getTime() || 0;
        return timeB - timeA;
      });
    });

    // Sort dates newest to oldest
    return Object.values(groups).sort((a, b) => b.date.localeCompare(a.date));
  }, [filteredExpenses]);

  // Reset visibleCount whenever any filter changes so pagination starts at page 1
  useEffect(() => {
    setVisibleCount(INITIAL_BATCH_SIZE);
  }, [effectiveSearch, selectedCategory, datePreset, customStartDate, customEndDate]);

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    setActiveSearch(searchInput.trim());
  };

  const handleClearSearch = () => {
    setSearchInput('');
    setActiveSearch('');
    setSelectedCategory('all');
    setDatePreset('all');
    setCustomStartDate('');
    setCustomEndDate('');
  };

  const handleChangeDatePreset = (nextPreset) => {
    setDatePreset(nextPreset);
    if (nextPreset === 'custom' && !customStartDate && !customEndDate) {
      const todayKey = getExpenseDateKey(new Date());
      setCustomStartDate(todayKey);
      setCustomEndDate(todayKey);
    }
  };

  const handleExportCSV = () => {
    if (!dateRange.isValid) {
      toast.warning(dateRange.error || 'Please fix the custom date range first.');
      return;
    }
    if (filteredExpenses.length === 0) {
      toast.warning('No matching expenses to export.');
      return;
    }
    const selectedCatLabel =
      selectedCategory !== 'all'
        ? categoryLabelMap.get(selectedCategory.toLowerCase()) || selectedCategory
        : 'All Categories';
    exportExpensesToCSV(filteredExpenses, {
      rangeText: dateRange.rangeText,
      categoryLabel: selectedCatLabel,
      searchQuery: effectiveSearch,
    });
    toast.success(`Exported ${filteredExpenses.length} expense${filteredExpenses.length === 1 ? '' : 's'} to CSV!`);
  };

  const handleExportPDF = () => {
    if (!dateRange.isValid) {
      toast.warning(dateRange.error || 'Please fix the custom date range first.');
      return;
    }
    if (filteredExpenses.length === 0) {
      toast.warning('No matching expenses to export.');
      return;
    }
    const selectedCatLabel =
      selectedCategory !== 'all'
        ? categoryLabelMap.get(selectedCategory.toLowerCase()) || selectedCategory
        : 'All Categories';
    const ok = exportExpensesToPDF(filteredExpenses, {
      rangeText: dateRange.rangeText,
      categoryLabel: selectedCatLabel,
      searchQuery: effectiveSearch,
      categoryBreakdown,
    });
    if (!ok) {
      toast.error('Could not open PDF print dialog.');
    }
  };

  // Infinite Scroll / Virtual batching via IntersectionObserver
  useEffect(() => {
    if (!loadMoreRef.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) {
          setVisibleCount((prev) => Math.min(prev + 10, groupedByDate.length));
        }
      },
      { rootMargin: '250px' }
    );

    observer.observe(loadMoreRef.current);
    return () => observer.disconnect();
  }, [groupedByDate.length]);

  const displayedGroups = useMemo(() => {
    return groupedByDate.slice(0, visibleCount);
  }, [groupedByDate, visibleCount]);

  const toggleDate = (dateKey) => {
    setOpenDates((prev) => ({
      ...prev,
      [dateKey]: !prev[dateKey],
    }));
  };

  const liquidAccounts = useMemo(() => {
    // Only liquid accounts (cash, mfs, bank, other) — exclude fixed deposits (fdr) and physical assets (asset)
    const registered = (availableAccounts || []).filter(
      (a) => a.type !== 'fdr' && a.type !== 'asset'
    );

    const map = new Map();
    registered.forEach((a) => map.set(a.name.toLowerCase(), a));

    // Common default liquid wallets if user hasn't explicitly registered them
    const defaults = [
      { name: 'Cash in Hand', type: 'cash' },
      { name: 'bKash', type: 'mfs' },
      { name: 'Nagad', type: 'mfs' },
    ];
    defaults.forEach((d) => {
      if (!map.has(d.name.toLowerCase())) {
        map.set(d.name.toLowerCase(), d);
      }
    });

    // If currently editing/selected account is not yet in map, preserve it
    if (form.account && !map.has(form.account.toLowerCase())) {
      map.set(form.account.toLowerCase(), {
        name: form.account,
        type: 'other',
      });
    }

    const all = Array.from(map.values());
    return {
      cash: all.filter((a) => a.type === 'cash'),
      mfs: all.filter((a) => a.type === 'mfs'),
      bank: all.filter((a) => a.type === 'bank'),
      other: all.filter((a) => a.type !== 'cash' && a.type !== 'mfs' && a.type !== 'bank'),
    };
  }, [availableAccounts, form.account]);

  const handleOpenAddForDate = (dateKey) => {
    setEditTx(null);
    const defaultAcc =
      availableAccounts.find((a) => a.type !== 'fdr' && a.type !== 'asset')?.name ||
      'Cash in Hand';
    setForm({
      title: '',
      amount: '',
      category: 'Food & drinks',
      account: defaultAcc,
      date: dateKey || localTodayKey(),
    });
    setShowModal(true);
  };

  const handleOpenEdit = (tx) => {
    setEditTx(tx);
    setForm({
      title: tx.note || '',
      amount: tx.amount,
      category: tx.category || 'General',
      account: tx.account || 'Cash in Hand',
      date: getExpenseDateKey(tx.date),
    });
    setShowModal(true);
  };

  const handleSaveModal = async (e) => {
    e.preventDefault();
    if (isSubmitting) return;
    const num = parseFloat(form.amount);
    if (isNaN(num) || num <= 0 || !form.title.trim()) {
      toast.error('Please enter a valid title and amount');
      return;
    }

    setIsSubmitting(true);
    try {
      const localId = editTx?.localId || uuidv4();
      const chosenAccount = (form.account || 'Cash in Hand').trim();
      // Phase 4C: stamp the stable account localId so later references survive renames.
      const chosenAccountId =
        (availableAccounts || []).find(
          (a) => String(a.name || '').toLowerCase() === chosenAccount.toLowerCase()
        )?.localId ?? null;
      const baseTx = {
        localId,
        type: 'expense',
        amount: num,
        category: form.category || 'General',
        account: chosenAccount,
        accountLocalId: chosenAccountId,
        date: new Date(form.date),
        note: form.title.trim(),
        synced: false,
        isDeleted: 0,
        clientUpdatedAt: new Date(),
      };

      // C1: stamp the active owner on create; preserve the original owner on update.
      // C7/C3: carry the authoritative base revision onto updates so the
      // revision-protected sync queue sends the correct expectedRevision.
      const record = editTx
        ? preserveOwnership(
            { ...baseTx, baseRevision: editTx.baseRevision ?? editTx.revision ?? null },
            editTx
          )
        : stampOwnership(baseTx, getActiveUserId());

      await db.transactions.put(record);
      await queueSync('transactions', localId);

      // Dynamic Balance Adjustment across Accounts
      if (editTx) {
        // Phase 4C: revert previous deduction by stable localId; never auto-create
        // a phantom account if the original account was renamed or deleted.
        await adjustAccountBalance(editTx.account || 'Cash in Hand', Number(editTx.amount), 'bank', {
          accountLocalId: editTx.accountLocalId,
          allowCreate: false,
        });
      }
      // Apply new expense deduction
      await adjustAccountBalance(chosenAccount, -num, 'bank', { accountLocalId: chosenAccountId });

      // C7: updates are pushed ONLY through the revision-protected sync queue
      // (queueSync above). There is intentionally no direct PUT here — a stale
      // direct write used to succeed silently (last-writer-wins) and de-queue the
      // guarded push. Creates stay conflict-free (the server keys on localId and
      // de-duplicates identical creates), so they are still sent immediately.
      if (isOnline && !editTx) {
        try {
          const { data } = await api.post('/transactions', record, {
            headers: { 'X-Ledger-Protocol-Version': '2' },
          });
          if (data?.pendingReview) {
            // Phase 0: parked server-side for ledger review without applying its
            // balance effect. Keep it queued so the durable conflict surface
            // reports it — never silently de-queue it.
            await refreshPendingCount();
          } else {
            const rev = data?.transaction?.revision;
            await db.transactions.update(localId, {
              synced: true,
              ...(rev !== undefined ? { baseRevision: rev, revision: rev } : {}),
            });
            await db.syncQueue
              .where({ userId: getActiveUserId(), entity: 'transactions', localId })
              .delete();
          }
        } catch {}
      }

      await refreshPendingCount();
      toast.success(editTx ? 'Expense updated successfully!' : 'Expense added successfully!');
      setShowModal(false);
      setEditTx(null);
      loadTransactions();
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async (tx) => {
    const ok = await confirm({
      title: 'Delete Expense',
      message: `Are you sure you want to delete "${tx.note || 'expense'}" for ৳${tx.amount}?`,
      confirmText: 'Delete Expense',
      danger: true,
    });
    if (!ok) return;

    await db.transactions.update(tx.localId, { isDeleted: 1, synced: false });
    await queueSync('transactions', tx.localId);

    // Revert account deduction so money returns to account balance
    // Phase 4C: revert by stable localId; never spawn a phantom account.
    await adjustAccountBalance(tx.account || 'Cash in Hand', Number(tx.amount), 'bank', {
      accountLocalId: tx.accountLocalId,
      allowCreate: false,
    });

    // C7: deletes are pushed ONLY through the revision-protected sync queue
    // (queueSync above) which sends the protocol version + expectedRevision and
    // surfaces a recoverable conflict if the server copy has moved on. The direct
    // DELETE was removed because it bypassed that protection and silently won.

    await refreshPendingCount();
    toast.info('Expense deleted');
    loadTransactions();
  };

  // Date Range Share generator
  const handleGenerateShareText = () => {
    if (!fromDate || !toDate) {
      toast.warning('Please choose both From and To dates');
      return;
    }
    if (fromDate > toDate) {
      toast.warning('From date must be on or before To date');
      return;
    }

    const filtered = allExpenses
      .filter((t) => {
        const d = getExpenseDateKey(t.date);
        return d >= fromDate && d <= toDate;
      })
      .sort((a, b) => new Date(a.date) - new Date(b.date));

    if (filtered.length === 0) {
      setShareText(`No expenses recorded between ${fromDate} and ${toDate}.`);
      return;
    }

    const total = sumMoney(filtered.map((t) => t.amount));

    const lines = [
      '📒 DAILY LEDGER — EXPENSE SUMMARY',
      `Period: ${fromDate} to ${toDate}`,
      '────────────────────────────',
    ];

    let currentDate = '';
    filtered.forEach((t) => {
      const dStr = new Date(t.date).toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      });
      if (dStr !== currentDate) {
        currentDate = dStr;
        lines.push(`\n📅 ${currentDate}:`);
      }
      lines.push(`  • ${t.note || 'Expense'}: ৳${Number(t.amount).toLocaleString('en-IN')}`);
    });

    lines.push('\n────────────────────────────');
    lines.push(`TOTAL EXPENSES: ৳${total.toLocaleString('en-IN')}`);
    lines.push(`Total Entries: ${filtered.length}`);
    lines.push('────────────────────────────');
    lines.push('Shared via Daily Ledger');

    const generated = lines.join('\n');
    setShareText(generated);
    setShareStatus('Ready to copy or share.');
    toast.success('Share text generated!');
  };

  const handleCopyShareText = async () => {
    if (!shareText.trim()) {
      handleGenerateShareText();
    }
    try {
      await navigator.clipboard.writeText(shareText);
      setShareStatus('Copied! Paste it into WhatsApp, Messenger, or chat.');
      toast.success('Copied to clipboard!');
    } catch {
      setShareStatus('Please select and copy manually.');
    }
  };

  const handleNativeShare = async () => {
    if (!shareText.trim()) {
      handleGenerateShareText();
    }
    if (navigator.share) {
      try {
        await navigator.share({
          title: 'Daily Ledger Expense Summary',
          text: shareText,
        });
        setShareStatus('Shared successfully!');
      } catch (err) {
        if (err.name !== 'AbortError') {
          handleCopyShareText();
        }
      }
    } else {
      handleCopyShareText();
    }
  };

  const fmt = (n) => `৳${Number(n || 0).toLocaleString('en-IN')}`;

  return (
    <div className="pitch-dashboard">
      {/* 1. EXPENSE SUMMARY CARD with dynamic filter support */}
      <div className="panel p-4 expense-total-panel">
        <div className="finance-summary-heading">
          <Receipt size={18} strokeWidth={ICON_STROKE} className="finance-summary-icon" aria-hidden="true" />
          <h2>{hasActiveFilters ? 'FILTERED EXPENSE SUMMARY' : 'EXPENSE SUMMARY'}</h2>
        </div>

        <div className="finance-summary-wrap">
          {/* Exactly identical structure and typography as Today tab */}
          <div className="balance-ring">
            <div className="balance-inner">
              <div className="balance-label">{hasActiveFilters ? 'FILTERED TOTAL' : 'TOTAL EXPENSE'}</div>
              <div id="expensePageTotal" className="balance-amount">
                {fmt(hasActiveFilters ? filteredTotal : totalExpenseAmount)}
              </div>
              <div className="balance-subtitle">
                {hasActiveFilters
                  ? `${filteredExpenses.length} ${filteredExpenses.length === 1 ? 'entry' : 'entries'} · ${filteredUniqueDays} ${filteredUniqueDays === 1 ? 'day' : 'days'}`
                  : `Calculated from ${uniqueRecordedDays} recorded days`}
              </div>
            </div>
          </div>

          {/* Roadmap 5B: surface the add-expense action on the Expenses page itself. */}
          <div className="balance-actions">
            <button
              type="button"
              onClick={() => handleOpenAddForDate()}
              className="balance-action"
              style={{ gap: '8px' }}
            >
              <Plus size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
              Add Expense
            </button>
          </div>
        </div>
      </div>

      {/* 2. Search by Title, Category & Advanced Date Filter */}
      <div className="panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '10px' }}>
          <div>
            <h2 className="panel-title">Search & Filter</h2>
            <p className="panel-sub">Combine title search, category filter, and date range to inspect expenses.</p>
          </div>
          {allExpenses.length > 0 && (
            <div className="adv-export-actions">
              <button
                type="button"
                className="secondary adv-export-btn"
                onClick={handleExportCSV}
                disabled={!dateRange.isValid || filteredExpenses.length === 0}
                title="Export matching expenses to CSV"
              >
                <Download size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
                <span>CSV</span>
              </button>
              <button
                type="button"
                className="secondary adv-export-btn"
                onClick={handleExportPDF}
                disabled={!dateRange.isValid || filteredExpenses.length === 0}
                title="Export matching expenses to PDF"
              >
                <FileText size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
                <span>PDF</span>
              </button>
            </div>
          )}
        </div>

        <form onSubmit={handleSearchSubmit} className="expense-search-form">
          <div className="expense-search-input-wrap">
            <input
              id="historySearch"
              type="text"
              className="field"
              placeholder="Search by expense title, category, or account..."
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
            {(searchInput || activeSearch) && (
              <button
                type="button"
                className="expense-search-clear-icon"
                onClick={() => {
                  setSearchInput('');
                  setActiveSearch('');
                }}
                title="Clear search text"
                aria-label="Clear search text"
              >
                <X size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
              </button>
            )}
          </div>
          <button
            type="submit"
            className="primary expense-search-btn"
            style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '6px' }}
          >
            <Search size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
            <span>Search</span>
          </button>
        </form>

        {/* Category Filter Row */}
        <div className="tx-search-filter-row" style={{ marginTop: '10px' }}>
          <div className="tx-category-select-wrap" style={{ flex: '1 1 100%', maxWidth: '100%' }}>
            <Tag size={15} strokeWidth={ICON_STROKE} className="tx-category-icon" aria-hidden="true" />
            <select
              className="tx-category-select"
              value={selectedCategory}
              onChange={(e) => setSelectedCategory(e.target.value)}
              aria-label="Filter expenses by category"
            >
              <option value="all">All Categories</option>
              {categoryOptions.map((cat) => (
                <option key={cat.value} value={cat.value}>{cat.label}</option>
              ))}
            </select>
          </div>
          {selectedCategory !== 'all' && (
            <button
              type="button"
              className="tx-filter-clear-btn"
              onClick={() => setSelectedCategory('all')}
            >
              <X size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
              <span>Clear</span>
            </button>
          )}
        </div>

        {/* Advanced Quick Date Filters + Custom Range */}
        <AdvancedDateFilter
          preset={datePreset}
          customStart={customStartDate}
          customEnd={customEndDate}
          dateRange={dateRange}
          onChangePreset={handleChangeDatePreset}
          onChangeCustomStart={setCustomStartDate}
          onChangeCustomEnd={setCustomEndDate}
          onResetDate={() => {
            setDatePreset('all');
            setCustomStartDate('');
            setCustomEndDate('');
          }}
        />

        {/* Dynamic Expense Summary & Category Breakdown */}
        {searchResults && (
          <div className="expense-search-summary-card">
            <div className="expense-search-summary" style={{ marginTop: 0, border: 0, padding: 0, background: 'transparent' }}>
              <div>
                <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
                  Showing <strong style={{ color: '#f8fafc' }}>{searchResults.query}</strong>
                  {searchResults.rangeText ? ` · ${searchResults.rangeText}` : ''}
                </div>
                <div style={{ fontSize: '1.25rem', fontWeight: 800, color: '#38bdf8', marginTop: '2px' }}>
                  {fmt(searchResults.total)}{' '}
                  <span style={{ fontSize: '0.78rem', fontWeight: 500, color: '#94a3b8' }}>
                    ({searchResults.count} matching {searchResults.count === 1 ? 'entry' : 'entries'})
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="secondary"
                onClick={handleClearSearch}
                style={{ padding: '6px 12px', fontSize: '0.78rem', fontWeight: 600, borderRadius: '8px' }}
              >
                Clear All Filters
              </button>
            </div>

            {categoryBreakdown.length > 0 && (
              <div className="adv-cat-breakdown">
                <div className="adv-cat-breakdown-heading">
                  <BarChart3 size={13} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
                  <span>Category Breakdown</span>
                </div>
                <div className="adv-cat-breakdown-grid">
                  {categoryBreakdown.slice(0, 6).map((cat) => (
                    <button
                      key={cat.label}
                      type="button"
                      className={`adv-cat-item ${matchesExpenseCategory(cat.value, selectedCategory) && selectedCategory !== 'all' ? 'active' : ''}`}
                      onClick={() =>
                        setSelectedCategory((prev) =>
                          prev !== 'all' && matchesExpenseCategory(cat.value, prev) ? 'all' : cat.value
                        )
                      }
                      title={`Click to filter by ${cat.label}`}
                    >
                      <div className="adv-cat-item-top">
                        <span className="adv-cat-name">{cat.label}</span>
                        <span className="adv-cat-amount">
                          {fmt(cat.amount)} <span className="adv-cat-meta">({cat.count} · {cat.percent}%)</span>
                        </span>
                      </div>
                      <div className="adv-cat-bar-track">
                        <div className="adv-cat-bar-fill" style={{ width: `${cat.percent}%` }} />
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 3. Search/Filter Results */}
      {hasActiveFilters && (
        <div className="tx-history-stream">
          {groupedByDate.length === 0 ? (
            <div className="panel text-center py-8">
              <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '10px', color: '#64748b' }}>
                <Search size={32} strokeWidth={ICON_STROKE} aria-hidden="true" />
              </div>
              <p className="panel-sub" style={{ marginBottom: '14px' }}>
                {!dateRange.isValid
                  ? dateRange.error
                  : `No expenses match your active filters${datePreset !== 'all' ? ` for ${dateRange.rangeText}` : ''}.`}
              </p>
              <button
                type="button"
                className="secondary"
                onClick={handleClearSearch}
                style={{ padding: '7px 16px', fontSize: '0.82rem', fontWeight: 600 }}
              >
                Clear All Filters
              </button>
            </div>
          ) : (
            <>
              {displayedGroups.map((group) => (
                <div key={group.date} className="tx-date-group">
                  <div className="tx-date-group-header">
                    <span className="tx-date-group-label">
                      {formatDateGroupHeading(group.date)}
                    </span>
                    <span className="tx-date-group-total">
                      Daily total: {fmt(group.total)}
                    </span>
                  </div>

                  <div className="tx-date-group-list">
                    {group.items.map((item) => (
                      <TransactionRow
                        key={item.localId}
                        item={item}
                        fmt={fmt}
                        onEdit={handleOpenEdit}
                        onDelete={handleDelete}
                      />
                    ))}
                  </div>
                </div>
              ))}

              {visibleCount < groupedByDate.length && (
                <div ref={loadMoreRef} style={{ textAlign: 'center', padding: '14px 0' }}>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() =>
                      setVisibleCount((prev) => Math.min(prev + 15, groupedByDate.length))
                    }
                    style={{
                      height: '40px',
                      padding: '0 20px',
                      borderRadius: '10px',
                      fontSize: '0.85rem',
                      fontWeight: 600,
                    }}
                  >
                    Load older matches ({groupedByDate.length - visibleCount} more)...
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* 4. Date Range Share & Export Panel */}
      <div className="panel">
        <h3 className="panel-title-md">Share expense list</h3>
        <p className="panel-sub mb-3">
          Choose a date range, create a readable list with the total, then copy it to WhatsApp, Messenger, or any chat.
        </p>

        <div className="date-range-row">
          <div className="form-item flex-1">
            <label className="form-label" htmlFor="exportFrom">From date</label>
            <input
              id="exportFrom"
              type="date"
              className="field"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
            />
          </div>
          <div className="form-item flex-1">
            <label className="form-label" htmlFor="exportTo">To date</label>
            <input
              id="exportTo"
              type="date"
              className="field"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
            />
          </div>
          <button
            id="shareExpenseBtn"
            type="button"
            className="primary self-end"
            onClick={handleGenerateShareText}
          >
            Create share text
          </button>
        </div>

        {shareText && (
          <div className="share-text-area-wrap">
            <textarea
              id="shareExpenseText"
              className="field w-full font-mono"
              rows={8}
              value={shareText}
              readOnly
            />
            <div className="share-actions-row">
              <button
                type="button"
                className="secondary"
                onClick={handleCopyShareText}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
              >
                <Copy size={15} strokeWidth={ICON_STROKE} aria-hidden="true" />
                <span>Copy ready text</span>
              </button>
              <button
                type="button"
                className="secondary"
                onClick={handleNativeShare}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
              >
                <Share2 size={15} strokeWidth={ICON_STROKE} aria-hidden="true" />
                <span>Share…</span>
              </button>
              {shareStatus && (
                <span className="share-status-msg">{shareStatus}</span>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 5. Add / Edit Expense Modal */}
      {showModal && (
        <div className="modal-overlay" onClick={() => setShowModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="modal-title">
              {editTx ? 'Edit Expense' : 'Add Expense'}
            </h2>
            <form onSubmit={handleSaveModal} className="modal-form">
              <div className="form-item">
                <label className="form-label" htmlFor="modal-date">Date</label>
                <input
                  id="modal-date"
                  type="date"
                  className="field"
                  value={form.date}
                  onChange={(e) => setForm({ ...form, date: e.target.value })}
                  required
                />
              </div>

              <div className="form-item">
                <label className="form-label" htmlFor="modal-title">Expense Title</label>
                <input
                  id="modal-title"
                  type="text"
                  className="field"
                  placeholder="e.g. Cha, Rickshaw, Dinner"
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                  required
                />
              </div>

              <div className="form-item">
                <label className="form-label" htmlFor="modal-amount">Amount (৳)</label>
                <input
                  id="modal-amount"
                  type="number"
                  step="any"
                  min="0.01"
                  className="field"
                  placeholder="0.00"
                  value={form.amount}
                  onChange={(e) => setForm({ ...form, amount: e.target.value })}
                  required
                />
              </div>

              <div className="form-item">
                <label className="form-label" htmlFor="modal-account">
                  Paid From Account (Liquid Cash)
                </label>
                <select
                  id="modal-account"
                  className="field"
                  value={form.account || 'Cash in Hand'}
                  onChange={(e) => setForm({ ...form, account: e.target.value })}
                  required
                >
                  {liquidAccounts.cash.length > 0 && (
                    <optgroup label="💵 Cash in Hand">
                      {liquidAccounts.cash.map((a) => (
                        <option key={a.localId || a.name} value={a.name}>
                          {a.name} {a.balance !== undefined ? `(৳${Number(a.balance || 0).toLocaleString('en-US')})` : ''}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {liquidAccounts.mfs.length > 0 && (
                    <optgroup label="📱 Mobile Wallets (bKash / Nagad / Rocket)">
                      {liquidAccounts.mfs.map((a) => (
                        <option key={a.localId || a.name} value={a.name}>
                          {a.name} {a.balance !== undefined ? `(৳${Number(a.balance || 0).toLocaleString('en-US')})` : ''}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {liquidAccounts.bank.length > 0 && (
                    <optgroup label="🏦 Bank Accounts">
                      {liquidAccounts.bank.map((a) => (
                        <option key={a.localId || a.name} value={a.name}>
                          {a.name} {a.balance !== undefined ? `(৳${Number(a.balance || 0).toLocaleString('en-US')})` : ''}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {liquidAccounts.other.length > 0 && (
                    <optgroup label="💳 Other Liquid Accounts">
                      {liquidAccounts.other.map((a) => (
                        <option key={a.localId || a.name} value={a.name}>
                          {a.name} {a.balance !== undefined ? `(৳${Number(a.balance || 0).toLocaleString('en-US')})` : ''}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>

              <div className="form-item">
                <label className="form-label" htmlFor="modal-category">Category</label>
                <select
                  id="modal-category"
                  className="field"
                  value={form.category}
                  onChange={(e) => setForm({ ...form, category: e.target.value })}
                >
                  {EXPENSE_CATEGORIES.map((cat) => (
                    <option key={cat.value} value={cat.value}>{cat.label}</option>
                  ))}
                </select>
              </div>

              <div className="modal-actions">
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setShowModal(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="primary" disabled={isSubmitting}>
                  {isSubmitting ? 'Saving...' : editTx ? 'Save Changes' : 'Add Expense'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
