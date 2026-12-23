import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { v4 as uuidv4 } from 'uuid';
import { Plus, Wallet, Pencil, Receipt, ChevronRight } from 'lucide-react';
import { ICON_STROKE } from '../components/AppIcons';
import TransactionRow, { formatDateGroupHeading } from '../components/TransactionRow';
import NotificationBell from '../components/NotificationBell';
import db, { getScopedRecords } from '../db/localDb';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useConfirm } from '../context/ConfirmContext';
import { queueSync, getActiveUserId } from '../services/syncService';
import { stampOwnership, preserveOwnership } from '../db/userScope';
import { adjustAccountBalance, getAllAccounts } from '../services/accountService';
import api from '../services/api';
import { markStartup } from '../utils/startupPerf';
import { getExpenseDateKey, localTodayKey } from '../utils/dateFilters';
import { sumMoney } from '../utils/money';
import { computeBalanceSummary } from '../utils/balanceRules';

export default function DashboardPage() {
  const { isOnline, refreshPendingCount } = useAuth();
  const toast = useToast();
  const { confirm } = useConfirm();
  const navigate = useNavigate();

  // Selected date for daily entry & entries for selected day (defaults to today)
  const todayStr = localTodayKey();
  const [selectedDate, setSelectedDate] = useState(todayStr);

  // Accounts state
  const [availableAccounts, setAvailableAccounts] = useState([]);

  // Modal & Form State for Expense Add/Edit
  const [showExpenseModal, setShowExpenseModal] = useState(false);
  const [editingTx, setEditingTx] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [expenseForm, setExpenseForm] = useState({
    title: '',
    amount: '',
    account: 'Cash in Hand',
    category: 'Food & drinks',
    date: todayStr,
  });

  // Data states
  const [stats, setStats] = useState({
    balance: 0,
    cashInHand: 0,
    todayTotal: 0,
    allExpenses: 0,
    recordedDays: 0,
    remaining: 0,
  });
  const [dayEntries, setDayEntries] = useState([]);
  const [dayTotal, setDayTotal] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    loadDashboardData();

    // Listen for delta sync updates
    const handleRemoteUpdate = () => {
      loadDashboardData();
    };
    window.addEventListener('daily_ledger:data_updated', handleRemoteUpdate);
    return () => window.removeEventListener('daily_ledger:data_updated', handleRemoteUpdate);
  }, [selectedDate]);

  const loadDashboardData = async () => {
    try {
      // 1. Load active transactions and accounts
      const [allTx, allAccounts] = await Promise.all([
        getScopedRecords('transactions', getActiveUserId()),
        getAllAccounts(),
      ]);
      markStartup('dl:db_ready', { txCount: allTx.length, accountCount: allAccounts.length });

      setAvailableAccounts(allAccounts);
      calculateMetrics(allTx, selectedDate, allAccounts);
    } catch (err) {
      console.error('Error loading dashboard data:', err);
    } finally {
      setLoading(false);
      markStartup('dl:first_usable', { route: '/' });
    }
  };

  const calculateMetrics = (txs, targetDate, accountsList = []) => {
    // Everyday expenses (excluding bank transfers/bank balance) drive the
    // "all recorded expenses" / "recorded days" tiles only.
    const everydayExpenses = txs.filter((t) => t.type === 'expense' && t.category !== 'Banking');

    const totalExpenseAmount = sumMoney(everydayExpenses.map((t) => t.amount));

    // Phase 4B: Cash in Hand and Liquid Balance are the authoritative balances
    // of the registered accounts. They are NEVER inferred from total income
    // minus total expenses, and a missing Cash/Money-Bag account yields 0.
    const { liquidBalance, cashInHand } = computeBalanceSummary(accountsList);

    // Days with expense records count
    const uniqueDays = new Set(
      everydayExpenses.map((t) => getExpenseDateKey(t.date)).filter(Boolean)
    );

    // Today's expenses (local calendar day)
    const todayFormatted = localTodayKey();
    const todayExpenses = everydayExpenses.filter((t) => {
      const d = getExpenseDateKey(t.date);
      return d === todayFormatted;
    });
    const todayTotal = sumMoney(todayExpenses.map((t) => t.amount));

    // Entries for selected date
    const selectedEntries = everydayExpenses.filter((t) => {
      const d = getExpenseDateKey(t.date);
      return d === targetDate;
    });
    const selectedTotal = sumMoney(selectedEntries.map((t) => t.amount));

    setStats({
      balance: liquidBalance,
      cashInHand,
      todayTotal,
      allExpenses: totalExpenseAmount,
      recordedDays: uniqueDays.size,
      remaining: liquidBalance,
    });
    setDayEntries(selectedEntries);
    setDayTotal(selectedTotal);
  };

  const liquidAccounts = React.useMemo(() => {
    // Only liquid capital accounts (cash, mfs, bank, other) — exclude fixed deposits (fdr) and physical assets (asset)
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
    if (expenseForm.account && !map.has(expenseForm.account.toLowerCase())) {
      map.set(expenseForm.account.toLowerCase(), {
        name: expenseForm.account,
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
  }, [availableAccounts, expenseForm.account]);

  const handleOpenAddExpense = (presetDate) => {
    setEditingTx(null);
    const defaultAcc =
      availableAccounts.find((a) => a.type !== 'fdr' && a.type !== 'asset')?.name ||
      'Cash in Hand';
    setExpenseForm({
      title: '',
      amount: '',
      account: defaultAcc,
      category: 'Food & drinks',
      date: presetDate || selectedDate || todayStr,
    });
    setShowExpenseModal(true);
  };

  const handleStartEdit = (entry) => {
    setEditingTx(entry);
    setExpenseForm({
      title: entry.note || '',
      amount: entry.amount,
      account: entry.account || 'Cash in Hand',
      category: entry.category || 'General',
      date: getExpenseDateKey(entry.date) || todayStr,
    });
    setShowExpenseModal(true);
  };

  const handleSaveExpenseModal = async (e) => {
    e.preventDefault();
    if (!expenseForm.title.trim() || !expenseForm.amount) return;

    setIsSubmitting(true);
    const numAmount = parseFloat(expenseForm.amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      toast.error('Please enter a valid amount');
      setIsSubmitting(false);
      return;
    }

    const localId = editingTx?.localId || uuidv4();
    const chosenAcc = (expenseForm.account || 'Cash in Hand').trim();
    // Phase 4C: stamp the stable account localId so later references survive renames.
    const chosenAccId =
      (availableAccounts || []).find(
        (a) => String(a.name || '').toLowerCase() === chosenAcc.toLowerCase()
      )?.localId ?? null;
    // Stamp ownership on create; preserve the original owner on update (C1).
    const baseTx = {
      localId,
      type: 'expense',
      amount: numAmount,
      category: expenseForm.category || 'General',
      account: chosenAcc,
      accountLocalId: chosenAccId,
      date: new Date(expenseForm.date),
      note: expenseForm.title.trim(),
      synced: false,
      isDeleted: 0,
      clientUpdatedAt: new Date(),
    };
    // C7/C3: carry the authoritative base revision onto updates so the
    // revision-protected sync queue sends the correct expectedRevision.
    const newTx = editingTx
      ? preserveOwnership(
          { ...baseTx, baseRevision: editingTx.baseRevision ?? editingTx.revision ?? null },
          editingTx
        )
      : stampOwnership(baseTx, getActiveUserId());

    try {
      await db.transactions.put(newTx);
      await queueSync('transactions', localId);

      // Reconcile balance
      if (editingTx) {
        // Phase 4C: revert by stable localId; never auto-create a phantom account.
        await adjustAccountBalance(editingTx.account || 'Cash in Hand', Number(editingTx.amount), 'bank', {
          accountLocalId: editingTx.accountLocalId,
          allowCreate: false,
        });
      }
      await adjustAccountBalance(chosenAcc, -numAmount, 'bank', { accountLocalId: chosenAccId });

      // C7: updates are pushed ONLY through the revision-protected sync queue
      // (queueSync above). There is intentionally no direct PUT here — a stale
      // direct write used to succeed silently (last-writer-wins) and de-queue the
      // guarded push. Creates stay conflict-free (the server keys on localId and
      // de-duplicates identical creates), so they are still sent immediately for a
      // fast first sync.
      if (isOnline && !editingTx) {
        try {
          const { data } = await api.post('/transactions', newTx, {
            headers: { 'X-Ledger-Protocol-Version': '2' },
          });
          if (data?.pendingReview) {
            // Phase 0: the server durably parked this write for ledger review and
            // did NOT apply its balance effect. Keep it queued so the durable
            // conflict surface reports it — never silently de-queue it.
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
      toast.success(editingTx ? 'Expense updated successfully!' : `Added ৳${numAmount} for "${expenseForm.title.trim()}"`);
      setShowExpenseModal(false);
      setEditingTx(null);
      await loadDashboardData();
    } catch (err) {
      toast.error('Failed to save expense');
      console.error(err);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteEntry = async (entry) => {
    const ok = await confirm({
      title: 'Delete Expense',
      message: `Are you sure you want to delete "${entry.note || 'expense'}" for ৳${entry.amount}?`,
      confirmText: 'Delete Expense',
      danger: true,
    });
    if (!ok) return;

    await db.transactions.update(entry.localId, { isDeleted: 1, synced: false });
    await queueSync('transactions', entry.localId);

    // Revert account deduction so money returns to account balance
    // Phase 4C: revert by stable localId; never spawn a phantom account.
    await adjustAccountBalance(entry.account || 'Cash in Hand', Number(entry.amount), 'bank', {
      accountLocalId: entry.accountLocalId,
      allowCreate: false,
    });

    // C7: deletes are pushed ONLY through the revision-protected sync queue
    // (queueSync above) which sends the protocol version + expectedRevision and
    // surfaces a recoverable conflict if the server copy has moved on. The direct
    // DELETE was removed because it bypassed that protection and silently won.

    toast.info('Entry deleted');
    loadDashboardData();
  };

  const fmt = (n) => `৳${Number(n || 0).toLocaleString('en-IN')}`;

  const todayLabel = new Date().toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

  return (
    <div className="pitch-dashboard">
      {/* 1. Neon Glowing Cash in Hand Hero — matching Expense Summary Circle */}
      <div className="panel p-4 expense-total-panel">
        <div className="finance-summary-heading-row">
          <div className="finance-summary-heading" style={{ marginBottom: 0 }}>
            <Wallet size={18} strokeWidth={ICON_STROKE} className="finance-summary-icon" aria-hidden="true" />
            <h2>CASH SUMMARY</h2>
          </div>
          <NotificationBell />
        </div>

        <div className="balance-screen" style={{ paddingTop: '8px', paddingBottom: '6px' }}>
          <div className="balance-ring">
            <div className="balance-inner">
              <div className="balance-label">CASH IN HAND</div>
              <div id="homeBalanceHero" className="balance-amount">
                {fmt(stats.cashInHand)}
              </div>
              <div className="balance-subtitle">
                Physical cash in hand · Real-time synced
              </div>
            </div>
          </div>

          <div className="balance-actions">
            <button
              type="button"
              onClick={() => handleOpenAddExpense(todayStr)}
              className="balance-action"
              style={{ gap: '8px' }}
            >
              <Plus size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
              Add Expense
              <ChevronRight size={17} strokeWidth={ICON_STROKE} className="balance-action-chevron" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => navigate('/accounts')}
              className="balance-action"
              style={{ gap: '8px' }}
            >
              <Wallet size={15} strokeWidth={ICON_STROKE} aria-hidden="true" />
              Banks & Assets
              <ChevronRight size={17} strokeWidth={ICON_STROKE} className="balance-action-chevron" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      {/* 2. 4-Box Summary Grid */}
      <div className="metrics-grid">
        <div
          className="panel p-4"
          onClick={() => navigate('/transactions')}
          style={{ cursor: 'pointer' }}
          title="Click to view full transaction list"
        >
          <div className="tiny-label">Today's total</div>
          <div id="todayTotal" className="metric-value">{fmt(stats.todayTotal)}</div>
          <div id="todayDateLabel" className="metric-sub">{todayLabel}</div>
        </div>

        <div
          className="panel p-4"
          onClick={() => navigate('/accounts')}
          style={{ cursor: 'pointer' }}
          title="Click to view all bank and wallet accounts"
        >
          <div className="tiny-label" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <Wallet size={14} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
            <span>Total liquid balance</span>
          </div>
          <div id="homeTotalLiquid" className="metric-value" style={{ color: '#38bdf8' }}>
            {fmt(stats.balance)}
          </div>
          <div className="metric-sub">Across Banks, Wallets & Cash</div>
        </div>

        <div
          className="panel p-4"
          onClick={() => navigate('/transactions')}
          style={{ cursor: 'pointer' }}
          title="Click to view full transaction list"
        >
          <div className="tiny-label">All recorded expenses</div>
          <div id="allTotal" className="metric-value">{fmt(stats.allExpenses)}</div>
          <div className="metric-sub">Calculated from itemized entries</div>
        </div>

        <div className="panel p-4">
          <div className="tiny-label">Recorded days</div>
          <div id="dayCount" className="metric-value">{stats.recordedDays}</div>
          <div className="metric-sub">Days with expense records</div>
        </div>
      </div>

      {/* 3. Today's Daily Transaction List */}
      <div className="panel p-4" style={{ marginTop: '12px' }}>
        <div className="finance-summary-heading-row" style={{ marginBottom: '10px' }}>
          <div className="finance-summary-heading" style={{ marginBottom: 0 }}>
            <Receipt size={15} strokeWidth={ICON_STROKE} className="finance-summary-icon" aria-hidden="true" />
            <h2 style={{ fontSize: '0.78rem' }}>{formatDateGroupHeading(selectedDate)}</h2>
          </div>
          {dayEntries.length > 0 && (
            <span style={{ fontSize: '0.82rem', color: '#38bdf8', fontWeight: 700 }}>
              {fmt(dayTotal)}
            </span>
          )}
        </div>

        {dayEntries.length === 0 ? (
          <div
            id="dash-no-entries"
            style={{
              textAlign: 'center',
              padding: '20px 0',
              color: '#64748b',
              fontSize: '0.85rem',
            }}
          >
            No expenses recorded for today.{' '}
            <button
              type="button"
              onClick={() => handleOpenAddExpense(selectedDate)}
              style={{
                background: 'none',
                border: 'none',
                color: '#38bdf8',
                cursor: 'pointer',
                fontSize: '0.85rem',
                padding: 0,
                textDecoration: 'underline',
              }}
            >
              Add one
            </button>
          </div>
        ) : (
          <div id="dash-daily-list">
            {dayEntries.map((item) => (
              <TransactionRow
                key={item.localId}
                item={item}
                fmt={fmt}
                onEdit={handleStartEdit}
                onDelete={handleDeleteEntry}
              />
            ))}
          </div>
        )}
      </div>

      {/* 4. Add / Edit Expense Modal */}
      {showExpenseModal && (
        <div className="modal-overlay" onClick={() => setShowExpenseModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '460px' }}>
            <div className="modal-header">
              <h2 className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                {editingTx ? (
                  <>
                    <Pencil size={18} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
                    <span>Edit Expense</span>
                  </>
                ) : (
                  <>
                    <Receipt size={18} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
                    <span>Add Expense</span>
                  </>
                )}
              </h2>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setShowExpenseModal(false)}
                title="Close modal"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveExpenseModal} className="modal-form">
              <div className="form-item">
                <label className="form-label" htmlFor="dash-expense-date">Date</label>
                <input
                  id="dash-expense-date"
                  type="date"
                  className="field"
                  value={expenseForm.date}
                  onChange={(e) => setExpenseForm({ ...expenseForm, date: e.target.value })}
                  required
                />
              </div>

              <div className="form-item">
                <label className="form-label" htmlFor="dash-expense-title">Expense Title</label>
                <input
                  id="dash-expense-title"
                  type="text"
                  className="field"
                  placeholder="e.g. Cha, Rickshaw, Lunch, Groceries"
                  value={expenseForm.title}
                  onChange={(e) => setExpenseForm({ ...expenseForm, title: e.target.value })}
                  required
                  autoFocus
                />
              </div>

              <div className="expense-modal-amount-category-grid">
                <div className="form-item">
                  <label className="form-label" htmlFor="dash-expense-amount">Amount (৳)</label>
                  <input
                    id="dash-expense-amount"
                    type="number"
                    min="0.01"
                    step="any"
                    className="field"
                    placeholder="35"
                    value={expenseForm.amount}
                    onChange={(e) => setExpenseForm({ ...expenseForm, amount: e.target.value })}
                    required
                  />
                </div>

                <div className="form-item">
                  <label className="form-label" htmlFor="dash-expense-category">Category</label>
                  <select
                    id="dash-expense-category"
                    className="field"
                    value={expenseForm.category}
                    onChange={(e) => setExpenseForm({ ...expenseForm, category: e.target.value })}
                  >
                    <option value="Food & drinks">Food & Drinks</option>
                    <option value="Transport">Transport / Fare</option>
                    <option value="Phone & communication">Phone & Internet</option>
                    <option value="Health">Health & Medicine</option>
                    <option value="Personal care">Personal Care</option>
                    <option value="Clothing">Clothing</option>
                    <option value="Study & supplies">Study & Supplies</option>
                    <option value="Housing">Housing & Rent</option>
                    <option value="Laundry & household">Household & Utilities</option>
                    <option value="General">General / Other</option>
                  </select>
                </div>
              </div>

              <div className="form-item">
                <label className="form-label" htmlFor="dash-expense-account">
                  Paid From Account (Liquid Cash)
                </label>
                <select
                  id="dash-expense-account"
                  className="field"
                  value={expenseForm.account}
                  onChange={(e) => setExpenseForm({ ...expenseForm, account: e.target.value })}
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

              <div className="modal-actions" style={{ marginTop: '16px' }}>
                <button
                  type="button"
                  onClick={() => setShowExpenseModal(false)}
                  className="secondary"
                  style={{ height: '42px', padding: '0 20px', borderRadius: '10px' }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="primary"
                  style={{ height: '42px', padding: '0 24px', borderRadius: '10px', fontWeight: 700 }}
                >
                  {isSubmitting ? 'Saving...' : editingTx ? 'Save Changes' : '+ Add Expense'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
