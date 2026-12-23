import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { v4 as uuidv4 } from 'uuid';
import { ListOrdered, Receipt, Search, Tag, X, Plus } from 'lucide-react';
import { ICON_STROKE } from '../components/AppIcons';
import DateFilterBar from '../components/DateFilterBar';
import db, { getScopedRecords } from '../db/localDb';
import api from '../services/api';
import { queueSync, getActiveUserId } from '../services/syncService';
import { stampOwnership, preserveOwnership } from '../db/userScope';
import { adjustAccountBalance, getAllAccounts } from '../services/accountService';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useConfirm } from '../context/ConfirmContext';
import TransactionRow, { formatDateGroupHeading } from '../components/TransactionRow';
import { getExpenseDateKey, localTodayKey } from '../utils/dateFilters';
import { sumMoney } from '../utils/money';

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

export default function TransactionsPage() {
  const { isOnline, refreshPendingCount } = useAuth();
  const toast = useToast();
  const { confirm } = useConfirm();
  const [searchParams] = useSearchParams();
  const highlightId = searchParams.get('highlight') || '';

  const [transactions, setTransactions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [availableAccounts, setAvailableAccounts] = useState([]);
  const [selectedDate, setSelectedDate] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Edit modal state
  const [showModal, setShowModal] = useState(false);
  const [editTx, setEditTx] = useState(null);
  // Phase 5A: guard against duplicate submits from repeated clicks/Enter.
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [form, setForm] = useState({
    title: '',
    amount: '',
    category: 'Food & drinks',
    account: 'Cash in Hand',
    // Phase 4E: use the user's local calendar date, not the UTC date.
    date: localTodayKey(),
  });

  // Infinite Scroll / batching
  const INITIAL_BATCH_SIZE = 15;
  const [visibleCount, setVisibleCount] = useState(INITIAL_BATCH_SIZE);
  const loadMoreRef = useRef(null);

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
      const local = await getScopedRecords('transactions', getActiveUserId());
      local.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
      setTransactions(local);

      getAllAccounts().then((accs) => {
        setAvailableAccounts(accs);
      });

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

  const allExpenses = useMemo(() => {
    return transactions.filter((t) => t.type === 'expense' && t.category !== 'Banking');
  }, [transactions]);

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

  const filteredExpenses = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allExpenses.filter((tx) => {
      if (selectedDate) {
        // Phase 4E: use timezone-aware key; preserves stored bare dates and
        // UTC-midnight ISO strings, localises genuine timestamps.
        const dateKey = getExpenseDateKey(tx.date);
        if (dateKey !== selectedDate) return false;
      }
      const txCat = (tx.category || 'General').trim();
      if (selectedCategory !== 'all' && txCat.toLowerCase() !== selectedCategory.toLowerCase()) {
        return false;
      }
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
  }, [allExpenses, selectedDate, selectedCategory, searchQuery, categoryLabelMap]);

  const filteredTotal = useMemo(() => {
    return sumMoney(filteredExpenses.map((tx) => tx.amount));
  }, [filteredExpenses]);

  const hasActiveFilters = Boolean(selectedDate || selectedCategory !== 'all' || searchQuery.trim());

  const clearAllFilters = () => {
    setSelectedDate('');
    setSelectedCategory('all');
    setSearchQuery('');
  };

  useEffect(() => {
    setVisibleCount(INITIAL_BATCH_SIZE);
  }, [selectedDate, selectedCategory, searchQuery]);

  const groupedByDate = useMemo(() => {
    const groups = {};
    filteredExpenses.forEach((tx) => {
      // Phase 4E: use timezone-aware key so a user in Dhaka after local midnight
      // sees the correct local calendar date, consistent with Dashboard/Reports.
      const dateKey = getExpenseDateKey(tx.date);
      if (!dateKey) return; // skip transactions with unparseable dates
      if (!groups[dateKey]) {
        groups[dateKey] = {
          date: dateKey,
          items: [],
        };
      }
      groups[dateKey].items.push(tx);
    });

    Object.values(groups).forEach((group) => {
      // Phase 5B: compute the daily total once after all items are collected so
      // sumMoney can round a single time rather than accumulating per step.
      group.total = sumMoney(group.items.map((tx) => tx.amount));
      group.items.sort((a, b) => {
        const timeA = new Date(a.clientUpdatedAt || a.createdAt || a.date).getTime() || 0;
        const timeB = new Date(b.clientUpdatedAt || b.createdAt || b.date).getTime() || 0;
        return timeB - timeA;
      });
    });

    return Object.values(groups).sort((a, b) => b.date.localeCompare(a.date));
  }, [filteredExpenses]);

  // When navigated via ?highlight=<localId> from a notification, ensure that group is visible & scroll to it
  useEffect(() => {
    if (!highlightId || loading) return;
    const idx = groupedByDate.findIndex((g) => g.items.some((item) => item.localId === highlightId));
    if (idx === -1) {
      if (hasActiveFilters) {
        clearAllFilters();
      }
      return;
    }
    if (idx >= visibleCount) {
      setVisibleCount(idx + 5);
      return;
    }
    const timer = setTimeout(() => {
      const el = document.querySelector(`[data-tx-id="${CSS.escape(highlightId)}"]`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 120);
    return () => clearTimeout(timer);
  }, [highlightId, loading, groupedByDate, visibleCount, hasActiveFilters]);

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

  const liquidAccounts = useMemo(() => {
    const registered = (availableAccounts || []).filter(
      (a) => a.type !== 'fdr' && a.type !== 'asset'
    );
    const map = new Map();
    registered.forEach((a) => map.set(a.name.toLowerCase(), a));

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

  // Roadmap 5B: open the shared expense modal in *add* mode (no editingTx),
  // defaulting to the caller's day (or today) and the primary non-asset account.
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
      // Phase 4E: extract the stored calendar date without shifting it by the
      // viewer's UTC offset; falls back to today's local date for safety.
      date: getExpenseDateKey(tx.date) || localTodayKey(),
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
      // Phase 4C: stamp the stable account localId so later references (and the
      // reversal) never depend on a name that may be renamed or duplicated.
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

      if (editTx) {
        // Phase 4C: revert by stable localId and never auto-create a phantom
        // account when the original account was renamed or deleted.
        await adjustAccountBalance(editTx.account || 'Cash in Hand', Number(editTx.amount), 'bank', {
          accountLocalId: editTx.accountLocalId,
          allowCreate: false,
        });
      }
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
    // Phase 4C: revert by stable localId; never spawn a phantom account if the
    // original account was renamed or deleted.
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

  const fmt = (n) => `৳${Number(n || 0).toLocaleString('en-IN')}`;

  return (
    <div className="pitch-dashboard">
      {/* Page Header & Modern Quick-Date + Calendar Filter Bar */}
      <div className="panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
          <div>
            <h2 className="panel-title" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <ListOrdered size={20} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
              <span>Transaction List</span>
            </h2>
            <p className="panel-sub">
              {hasActiveFilters
                ? `Showing ${filteredExpenses.length} matching ${filteredExpenses.length === 1 ? 'entry' : 'entries'} · Total: ${fmt(filteredTotal)}`
                : `Chronological expense history grouped by date (${allExpenses.length} entries).`}
            </p>
          </div>
          {/* Roadmap 5B: add-entry action reachable straight from the Transaction List. */}
          <button
            type="button"
            className="primary"
            onClick={() => handleOpenAddForDate()}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <Plus size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
            <span>Add Expense</span>
          </button>
        </div>

        <DateFilterBar selectedDate={selectedDate} onChangeDate={setSelectedDate} />

        <div className="tx-search-filter-row">
          <div className="tx-search-input-wrap">
            <Search size={16} strokeWidth={ICON_STROKE} className="tx-search-icon" aria-hidden="true" />
            <input
              type="text"
              className="tx-search-input"
              placeholder="Search by title, category, or account..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Search expenses by title, category, or account"
            />
            {searchQuery && (
              <button
                type="button"
                className="tx-search-clear-icon"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
              >
                <X size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="tx-category-select-wrap">
            <Tag size={15} strokeWidth={ICON_STROKE} className="tx-category-icon" aria-hidden="true" />
            <select
              className="tx-category-select"
              value={selectedCategory}
              onChange={(e) => setSelectedCategory(e.target.value)}
              aria-label="Filter expenses by category"
            >
              <option value="all">All Categories</option>
              {categoryOptions.map((cat) => (
                <option key={cat.value} value={cat.value}>
                  {cat.label}
                </option>
              ))}
            </select>
          </div>

          {(selectedCategory !== 'all' || searchQuery.trim()) && (
            <button
              type="button"
              className="tx-filter-clear-btn"
              onClick={clearAllFilters}
            >
              <X size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
              <span>Clear</span>
            </button>
          )}
        </div>
      </div>

      {/* Date-Grouped Banking Transaction History */}
      <div className="tx-history-stream">
        {loading ? (
          <div className="panel text-center py-8">
            <div className="spinner-lg mx-auto mb-3" />
            <p className="panel-sub">Loading transaction list...</p>
          </div>
        ) : groupedByDate.length === 0 ? (
          <div className="panel text-center py-8">
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '10px', color: '#64748b' }}>
              <Receipt size={32} strokeWidth={ICON_STROKE} aria-hidden="true" />
            </div>
            <p className="panel-sub" style={{ marginBottom: hasActiveFilters ? '14px' : '0' }}>
              {hasActiveFilters
                ? 'No expenses match your current filters.'
                : 'No recorded expenses yet.'}
            </p>
            {hasActiveFilters && (
              <button
                type="button"
                className="secondary"
                onClick={clearAllFilters}
                style={{ padding: '7px 16px', fontSize: '0.82rem', fontWeight: 600 }}
              >
                Show All Expenses
              </button>
            )}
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
                      highlighted={highlightId === item.localId}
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
                  Load older days ({groupedByDate.length - visibleCount} more)...
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* Edit Expense Modal */}
      {showModal && (
        <div className="modal-overlay" onClick={() => setShowModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="modal-title">
              {editTx ? 'Edit Expense' : 'Add Expense'}
            </h2>
            <form onSubmit={handleSaveModal} className="modal-form">
              <div className="form-item">
                <label className="form-label" htmlFor="tx-modal-date">Date</label>
                <input
                  id="tx-modal-date"
                  type="date"
                  className="field"
                  value={form.date}
                  onChange={(e) => setForm({ ...form, date: e.target.value })}
                  required
                />
              </div>

              <div className="form-item">
                <label className="form-label" htmlFor="tx-modal-title">Expense Title</label>
                <input
                  id="tx-modal-title"
                  type="text"
                  className="field"
                  placeholder="e.g. Cha, Rickshaw, Dinner"
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                  required
                />
              </div>

              <div className="form-item">
                <label className="form-label" htmlFor="tx-modal-amount">Amount (৳)</label>
                <input
                  id="tx-modal-amount"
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
                <label className="form-label" htmlFor="tx-modal-account">
                  Paid From Account (Liquid Cash)
                </label>
                <select
                  id="tx-modal-account"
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
                <label className="form-label" htmlFor="tx-modal-category">Category</label>
                <select
                  id="tx-modal-category"
                  className="field"
                  value={form.category}
                  onChange={(e) => setForm({ ...form, category: e.target.value })}
                >
                  {EXPENSE_CATEGORIES.map((cat) => (
                    <option key={cat.value} value={cat.value}>
                      {cat.label}
                    </option>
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
