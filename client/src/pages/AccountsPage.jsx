import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { v4 as uuidv4 } from 'uuid';
import {
  Landmark,
  Smartphone,
  Banknote,
  ScrollText,
  Gem,
  Wallet,
  ArrowLeftRight,
  Plus,
  Building2,
  Hash,
  Clock,
  BarChart3,
  Paperclip,
  FileText,
  Pencil,
} from 'lucide-react';
import { ICON_STROKE } from '../components/AppIcons';
import db, { getScopedRecords } from '../db/localDb';
import api from '../services/api';
import { queueSync, getActiveUserId } from '../services/syncService';
import { stampOwnership, preserveOwnership } from '../db/userScope';
import { recordInterAccountTransfer } from '../services/accountService';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { useConfirm } from '../context/ConfirmContext';
import { getExpenseDateKey, localTodayKey, formatShortHumanDate } from '../utils/dateFilters';

export default function AccountsPage() {
  const { isOnline, refreshPendingCount } = useAuth();
  const toast = useToast();
  const { confirm } = useConfirm();
  const navigate = useNavigate();

  const [accounts, setAccounts] = useState([]);
  const [allTransactions, setAllTransactions] = useState([]);
  const [loading, setLoading] = useState(true);

  // Active Category Tab: 'all' | 'liquid' | 'fdr' | 'asset'
  const [activeTab, setActiveTab] = useState('all');

  // Modals
  const [showAddModal, setShowAddModal] = useState(false);
  const [showTransferModal, setShowTransferModal] = useState(false);
  const [selectedStatementAccount, setSelectedStatementAccount] = useState(null);
  const [editingAccount, setEditingAccount] = useState(null);
  const [viewingDocument, setViewingDocument] = useState(null);
  const [isUploadingDoc, setIsUploadingDoc] = useState(false);
  const [isSavingAccount, setIsSavingAccount] = useState(false);
  // Phase 5A: guard against duplicate submits from repeated clicks/Enter.
  const [isTransferring, setIsTransferring] = useState(false);

  // Statement Drawer Search
  const [statementSearch, setStatementSearch] = useState('');

  // Transfer Form State
  const [transferForm, setTransferForm] = useState({
    fromAccount: '',
    toAccount: '',
    amount: '',
    fee: '',
    // Phase 5A: use the user's local calendar date, not the UTC date.
    date: localTodayKey(),
    note: '',
  });

  // Account Add/Edit Form State
  const [accountForm, setAccountForm] = useState({
    name: '',
    type: 'bank', // 'bank' | 'mfs' | 'cash' | 'fdr' | 'asset'
    balance: '',
    institution: '',
    accountNumber: '',
    maturityDate: '',
    notes: '',
    documentUrl: '',
    documentName: '',
    documentType: '',
  });

  useEffect(() => {
    loadAllData();

    const handleRemoteUpdate = () => {
      loadAllData();
    };
    window.addEventListener('daily_ledger:data_updated', handleRemoteUpdate);
    return () => window.removeEventListener('daily_ledger:data_updated', handleRemoteUpdate);
  }, []);

  const loadAllData = async () => {
    setLoading(true);
    try {
      // 1. Load accounts for the active user from db (C5)
      const localAcc = await getScopedRecords('accounts', getActiveUserId());
      setAccounts(localAcc);

      // 2. Load all transactions for the active user
      const txs = await getScopedRecords('transactions', getActiveUserId());
      setAllTransactions(txs);

      if (isOnline) {
        api
          .get('/accounts')
          .then(async ({ data }) => {
            if (data?.accounts) {
              await db.accounts.bulkPut(
                data.accounts.map((a) =>
                  stampOwnership(
                    { ...a, synced: true, isDeleted: a.isDeleted ? 1 : 0 },
                    a.userId || getActiveUserId()
                  )
                )
              );
              const freshAcc = await getScopedRecords('accounts', getActiveUserId());
              setAccounts(freshAcc);
            }
          })
          .catch(() => {});
      }
    } finally {
      setLoading(false);
    }
  };

  // Group accounts by classification
  const liquidAccounts = useMemo(() => {
    return accounts.filter((a) => a.type === 'bank' || a.type === 'mfs' || a.type === 'cash' || !a.type);
  }, [accounts]);

  const fdrAccounts = useMemo(() => {
    return accounts.filter((a) => a.type === 'fdr');
  }, [accounts]);

  const assetAccounts = useMemo(() => {
    return accounts.filter((a) => a.type === 'asset');
  }, [accounts]);

  // Aggregate Balances
  const totalLiquidBalance = useMemo(() => {
    return liquidAccounts.reduce((sum, a) => sum + (Number(a.balance) || 0), 0);
  }, [liquidAccounts]);

  const totalFdrBalance = useMemo(() => {
    return fdrAccounts.reduce((sum, a) => sum + (Number(a.balance) || 0), 0);
  }, [fdrAccounts]);

  const totalAssetBalance = useMemo(() => {
    return assetAccounts.reduce((sum, a) => sum + (Number(a.balance) || 0), 0);
  }, [assetAccounts]);

  const totalNetWorth = useMemo(() => {
    return totalLiquidBalance + totalFdrBalance + totalAssetBalance;
  }, [totalLiquidBalance, totalFdrBalance, totalAssetBalance]);

  // Filtered accounts list based on active tab
  const displayedAccounts = useMemo(() => {
    let list = accounts;
    if (activeTab === 'liquid') list = liquidAccounts;
    else if (activeTab === 'fdr') list = fdrAccounts;
    else if (activeTab === 'asset') list = assetAccounts;
    return [...list].sort((a, b) => (Number(b.balance) || 0) - (Number(a.balance) || 0));
  }, [accounts, activeTab, liquidAccounts, fdrAccounts, assetAccounts]);

  // Get transaction count for account
  const getEntriesCountForAccount = (accName) => {
    if (!accName) return 0;
    return allTransactions.filter(
      (t) => t.account === accName || t.toAccount === accName
    ).length;
  };

  // Type metadata helper
  const getTypeMeta = (type) => {
    switch (type) {
      case 'mfs':
        return { label: 'MOBILE WALLET', Icon: Smartphone, color: '#ec4899', bg: 'rgba(236, 72, 153, 0.12)' };
      case 'cash':
        return { label: 'CASH', Icon: Banknote, color: '#10b981', bg: 'rgba(16, 185, 129, 0.12)' };
      case 'fdr':
        return { label: 'FIXED DEPOSIT / DPS', Icon: ScrollText, color: '#a855f7', bg: 'rgba(168, 85, 247, 0.12)' };
      case 'asset':
        return { label: 'PHYSICAL ASSET', Icon: Gem, color: '#f59e0b', bg: 'rgba(245, 158, 11, 0.12)' };
      case 'bank':
      default:
        return { label: 'BANK ACCOUNT', Icon: Landmark, color: '#38bdf8', bg: 'rgba(56, 189, 248, 0.12)' };
    }
  };

  // Open Add Account Modal
  const handleOpenAddAccount = () => {
    setEditingAccount(null);
    setAccountForm({
      name: '',
      type: activeTab === 'fdr' ? 'fdr' : activeTab === 'asset' ? 'asset' : 'bank',
      balance: '',
      institution: '',
      accountNumber: '',
      maturityDate: '',
      notes: '',
      documentUrl: '',
      documentName: '',
      documentType: '',
    });
    setShowAddModal(true);
  };

  // Open Edit Account Modal
  const handleOpenEditAccount = (acc) => {
    setEditingAccount(acc);
    setAccountForm({
      name: acc.name || '',
      type: acc.type || 'bank',
      balance: acc.balance !== undefined ? String(acc.balance) : '0',
      institution: acc.institution || '',
      accountNumber: acc.accountNumber || '',
      maturityDate: acc.maturityDate ? getExpenseDateKey(acc.maturityDate) : '',
      notes: acc.notes || '',
      documentUrl: acc.documentUrl || '',
      documentName: acc.documentName || '',
      documentType: acc.documentType || '',
    });
    setShowAddModal(true);
  };

  // Handle Document Upload & Client-side Compression
  const handleDocumentChange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 8 * 1024 * 1024) {
      toast.warning('File size is too large. Please select a document under 8MB.');
      return;
    }

    setIsUploadingDoc(true);

    try {
      if (file.type.startsWith('image/')) {
        const reader = new FileReader();
        reader.onload = (event) => {
          const img = new Image();
          img.onload = () => {
            const maxDim = 1280;
            let width = img.width;
            let height = img.height;

            if (width > maxDim || height > maxDim) {
              if (width > height) {
                height = Math.round((height * maxDim) / width);
                width = maxDim;
              } else {
                width = Math.round((width * maxDim) / height);
                height = maxDim;
              }
            }

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, width, height);

            const compressedDataUrl = canvas.toDataURL('image/jpeg', 0.82);
            setAccountForm((prev) => ({
              ...prev,
              documentUrl: compressedDataUrl,
              documentName: file.name,
              documentType: 'image/jpeg',
            }));
            setIsUploadingDoc(false);
            toast.success(`Attached "${file.name}"`);
          };
          img.onerror = () => {
            setIsUploadingDoc(false);
            toast.error('Failed to process image');
          };
          img.src = event.target.result;
        };
        reader.readAsDataURL(file);
      } else if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
        if (file.size > 5 * 1024 * 1024) {
          setIsUploadingDoc(false);
          toast.warning('Please select a PDF under 5MB.');
          return;
        }
        const reader = new FileReader();
        reader.onload = (event) => {
          setAccountForm((prev) => ({
            ...prev,
            documentUrl: event.target.result,
            documentName: file.name,
            documentType: 'application/pdf',
          }));
          setIsUploadingDoc(false);
          toast.success(`Attached PDF "${file.name}"`);
        };
        reader.onerror = () => {
          setIsUploadingDoc(false);
          toast.error('Failed to read PDF file');
        };
        reader.readAsDataURL(file);
      } else {
        setIsUploadingDoc(false);
        toast.warning('Unsupported file type. Please upload an image (JPG, PNG) or PDF document.');
      }
    } catch (err) {
      setIsUploadingDoc(false);
      console.error('Error handling document upload:', err);
      toast.error('Failed to upload document');
    }
  };

  const handleRemoveDocument = () => {
    setAccountForm((prev) => ({
      ...prev,
      documentUrl: '',
      documentName: '',
      documentType: '',
    }));
    toast.info('Document removed');
  };

  // Save Add/Edit Account
  const handleSaveAccount = async (e) => {
    e.preventDefault();
    if (isSavingAccount) return;

    const cleanName = accountForm.name.trim();
    if (!cleanName) {
      toast.warning('Please enter an account name.');
      return;
    }
    const numBal = parseFloat(accountForm.balance) || 0;

    setIsSavingAccount(true);

    try {
      const now = new Date();
      if (editingAccount) {
        const updated = preserveOwnership({
          ...editingAccount,
          name: cleanName,
          type: accountForm.type,
          balance: numBal,
          institution: accountForm.institution.trim(),
          accountNumber: accountForm.accountNumber.trim(),
          maturityDate: accountForm.maturityDate ? new Date(accountForm.maturityDate) : null,
          notes: accountForm.notes.trim(),
          documentUrl: accountForm.documentUrl || null,
          documentName: accountForm.documentName || '',
          documentType: accountForm.documentType || '',
          synced: false,
          clientUpdatedAt: now,
        }, editingAccount);
        await db.accounts.put(updated);
        await queueSync('accounts', updated.localId, 'update', updated);
        refreshPendingCount();

        setAccounts((prev) =>
          prev.map((a) => (a.localId === updated.localId ? updated : a))
        );
        toast.success(`Account "${cleanName}" updated.`);
      } else {
        const newAcc = stampOwnership({
          localId: uuidv4(),
          name: cleanName,
          type: accountForm.type,
          balance: numBal,
          institution: accountForm.institution.trim(),
          accountNumber: accountForm.accountNumber.trim(),
          maturityDate: accountForm.maturityDate ? new Date(accountForm.maturityDate) : null,
          notes: accountForm.notes.trim(),
          documentUrl: accountForm.documentUrl || null,
          documentName: accountForm.documentName || '',
          documentType: accountForm.documentType || '',
          synced: false,
          isDeleted: 0,
          clientUpdatedAt: now,
        }, getActiveUserId());
        await db.accounts.add(newAcc);
        await queueSync('accounts', newAcc.localId, 'create', newAcc);
        refreshPendingCount();

        setAccounts((prev) => [...prev, newAcc]);
        toast.success(`Account "${cleanName}" added successfully.`);
      }

      setShowAddModal(false);
      setEditingAccount(null);
    } catch (err) {
      console.error(err);
      toast.error('Failed to save account');
    } finally {
      setIsSavingAccount(false);
    }
  };

  // Delete Account
  const handleDeleteAccount = async (acc) => {
    const ok = await confirm({
      title: 'Delete Account',
      message: `Are you sure you want to delete the account "${acc.name}"? It will be removed from your accounts list.`,
      confirmText: 'Delete Account',
      danger: true,
    });
    if (!ok) return;

    try {
      const updated = preserveOwnership({ ...acc, isDeleted: 1, synced: false, clientUpdatedAt: new Date() }, acc);
      await db.accounts.put(updated);
      await queueSync('accounts', acc.localId, 'delete', { localId: acc.localId });
      refreshPendingCount();

      setAccounts((prev) => prev.filter((a) => a.localId !== acc.localId));
      setShowAddModal(false);
      setEditingAccount(null);
      if (selectedStatementAccount?.localId === acc.localId) {
        setSelectedStatementAccount(null);
      }
      toast.info(`Account "${acc.name}" deleted.`);
    } catch (err) {
      toast.error('Failed to delete account');
    }
  };

  // Open Transfer Modal
  const handleOpenTransfer = () => {
    const defaultFrom = liquidAccounts[0]?.name || '';
    const defaultTo = liquidAccounts.find((a) => a.name !== defaultFrom)?.name || '';
    setTransferForm({
      fromAccount: defaultFrom,
      toAccount: defaultTo,
      amount: '',
      fee: '',
      // Phase 5A: use the user's local calendar date, not the UTC date.
      date: localTodayKey(),
      note: '',
    });
    setShowTransferModal(true);
  };

  // Execute Transfer
  const handleExecuteTransfer = async (e) => {
    e.preventDefault();
    if (isTransferring) return;
    setIsTransferring(true);
    try {
      await recordInterAccountTransfer({
        fromAccount: transferForm.fromAccount,
        toAccount: transferForm.toAccount,
        amount: transferForm.amount,
        fee: transferForm.fee,
        date: transferForm.date,
        note: transferForm.note,
      });

      refreshPendingCount();
      toast.success(
        `Transferred ৳${Number(transferForm.amount).toLocaleString('en-US')} from ${transferForm.fromAccount} to ${transferForm.toAccount}!`
      );
      setShowTransferModal(false);
      await loadAllData();
    } catch (err) {
      toast.error(err.message || 'Transfer failed');
    } finally {
      setIsTransferring(false);
    }
  };

  // Statement entries for the selected account drawer
  const statementEntries = useMemo(() => {
    if (!selectedStatementAccount) return [];
    const accName = selectedStatementAccount.name.toLowerCase();
    const q = statementSearch.trim().toLowerCase();

    const related = allTransactions.filter((t) => {
      const fromMatch = (t.account || '').toLowerCase() === accName;
      const toMatch = (t.toAccount || '').toLowerCase() === accName;
      return fromMatch || toMatch;
    });

    const mapped = related.map((t) => {
      const isTransfer = t.type === 'transfer';
      const isTransferOut = isTransfer && (t.account || '').toLowerCase() === accName;
      const isTransferIn = isTransfer && (t.toAccount || '').toLowerCase() === accName;
      const isExpense = t.type === 'expense' || isTransferOut;
      const isIncome = t.type === 'income' || isTransferIn;

      let label = t.note || (isExpense ? 'Expense' : 'Deposit');
      if (isTransferOut) {
        label = `Transfer to ${t.toAccount}${t.note ? ` (${t.note})` : ''}`;
      } else if (isTransferIn) {
        label = `Transfer from ${t.account}${t.note ? ` (${t.note})` : ''}`;
      }

      return {
        ...t,
        displayLabel: label,
        isExpense,
        isIncome,
        displaySign: isExpense ? '−' : '+',
        // Phase 5C: use getExpenseDateKey (timezone-safe) + formatShortHumanDate
        // so bare YYYY-MM-DD dates are not shifted by UTC midnight parsing.
        formattedDate: formatShortHumanDate(getExpenseDateKey(t.date)),
      };
    });

    if (!q) return mapped.sort((a, b) => new Date(b.date) - new Date(a.date));

    return mapped
      .filter((item) => {
        return (
          item.displayLabel.toLowerCase().includes(q) ||
          (item.category || '').toLowerCase().includes(q) ||
          item.formattedDate.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => new Date(b.date) - new Date(a.date));
  }, [selectedStatementAccount, allTransactions, statementSearch]);

  const statementTotals = useMemo(() => {
    let inflow = 0;
    let outflow = 0;
    statementEntries.forEach((e) => {
      if (e.isExpense) outflow += Number(e.amount) || 0;
      else inflow += Number(e.amount) || 0;
    });
    return { inflow, outflow };
  }, [statementEntries]);

  const fmt = (n) => `৳${Number(n || 0).toLocaleString('en-US')}`;

  return (
    <div className="bank-page-container">
      {/* 1. Neon Glowing Hero: Total Liquid vs Net Worth */}
      <div className="panel p-4 expense-total-panel">
        <div className="finance-summary-heading">
          <Landmark size={18} strokeWidth={ICON_STROKE} className="finance-summary-icon" aria-hidden="true" />
          <h2>CAPITAL & ASSETS COMMAND CENTER</h2>
        </div>

        <div className="finance-summary-wrap">
          <div className="balance-ring">
            <div className="balance-inner">
              <div className="balance-label">TOTAL LIQUID BALANCE</div>
              <div id="bankCircleTotal" className="balance-amount">
                {fmt(totalLiquidBalance)}
              </div>
              <div className="balance-subtitle">
                Available to spend today across {liquidAccounts.length} liquid{' '}
                {liquidAccounts.length === 1 ? 'account' : 'accounts'}
              </div>
            </div>
          </div>
        </div>

        {/* Quick Actions Bar */}
        <div className="bank-action-btn-row">
          <button
            type="button"
            onClick={handleOpenTransfer}
            className="bank-add-action-btn transfer-btn"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <ArrowLeftRight size={15} strokeWidth={ICON_STROKE} aria-hidden="true" />
            <span>Transfer Funds</span>
          </button>
          <button
            type="button"
            onClick={handleOpenAddAccount}
            className="bank-add-action-btn add-btn"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <Plus size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
            <span>Add Account</span>
          </button>
        </div>
      </div>

      {/* 2. Headline Metrics Grid: Liquid, FDR, Physical Assets, Net Worth */}
      <div className="bank-metrics-grid">
        <div className="bank-metric-card">
          <div className="bank-metric-tag" style={{ color: '#38bdf8', display: 'flex', alignItems: 'center', gap: '6px' }}>
            <Wallet size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
            <span>Liquid Capital</span>
          </div>
          <div className="bank-metric-val">{fmt(totalLiquidBalance)}</div>
          <p className="bank-metric-sub">
            Cash, bKash & Bank checking ({liquidAccounts.length} accounts)
          </p>
        </div>

        <div className="bank-metric-card">
          <div className="bank-metric-tag" style={{ color: '#a855f7', display: 'flex', alignItems: 'center', gap: '6px' }}>
            <ScrollText size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
            <span>Fixed Deposits & DPS</span>
          </div>
          <div className="bank-metric-val">{fmt(totalFdrBalance)}</div>
          <p className="bank-metric-sub">
            Locked term deposits ({fdrAccounts.length} schemes)
          </p>
        </div>

        <div className="bank-metric-card">
          <div className="bank-metric-tag" style={{ color: '#f59e0b', display: 'flex', alignItems: 'center', gap: '6px' }}>
            <Gem size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
            <span>Physical Assets</span>
          </div>
          <div className="bank-metric-val">{fmt(totalAssetBalance)}</div>
          <p className="bank-metric-sub">
            Gold, land & property ({assetAccounts.length} assets)
          </p>
        </div>

        <div className="bank-metric-card" style={{ border: '1px solid rgba(56, 189, 248, 0.35)', background: '#0a101d' }}>
          <div className="bank-metric-tag" style={{ color: '#34d399', display: 'flex', alignItems: 'center', gap: '6px' }}>
            <Landmark size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
            <span>Total Net Worth</span>
          </div>
          <div className="bank-metric-val" style={{ color: '#34d399' }}>{fmt(totalNetWorth)}</div>
          <p className="bank-metric-sub">
            Combined total of liquid capital and stored wealth
          </p>
        </div>
      </div>

      {/* 3. Account-wise Directory with Filter Tabs */}
      <div className="bank-accounts-panel">
        <div className="bank-panel-header">
          <div>
            <h3 className="bank-panel-title">Accounts & Assets Directory</h3>
            <p className="bank-panel-subtitle">
              Tap any card to view its full transaction statement and history.
            </p>
          </div>

          {/* Classification Filter Tabs */}
          <div className="bank-tabs-scroll">
            <button
              type="button"
              onClick={() => setActiveTab('all')}
              className="bank-tab-btn"
              style={{
                background: activeTab === 'all' ? '#38bdf8' : '#141a27',
                color: activeTab === 'all' ? '#000' : '#94a3b8',
              }}
            >
              All ({accounts.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('liquid')}
              className="bank-tab-btn"
              style={{
                background: activeTab === 'liquid' ? '#38bdf8' : '#141a27',
                color: activeTab === 'liquid' ? '#000' : '#94a3b8',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <Wallet size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
              <span>Liquid ({liquidAccounts.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('fdr')}
              className="bank-tab-btn"
              style={{
                background: activeTab === 'fdr' ? '#a855f7' : '#141a27',
                color: activeTab === 'fdr' ? '#fff' : '#94a3b8',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <ScrollText size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
              <span>Fixed Deposits ({fdrAccounts.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('asset')}
              className="bank-tab-btn"
              style={{
                background: activeTab === 'asset' ? '#f59e0b' : '#141a27',
                color: activeTab === 'asset' ? '#000' : '#94a3b8',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <Gem size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
              <span>Assets ({assetAccounts.length})</span>
            </button>
          </div>
        </div>

        {/* Accounts List */}
        <div className="bank-accounts-list">
          {displayedAccounts.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '36px 0', color: '#64748b' }}>
              <p style={{ fontSize: '0.95rem', fontWeight: 600 }}>No accounts in this category yet.</p>
              <button
                type="button"
                onClick={handleOpenAddAccount}
                style={{
                  marginTop: '10px',
                  background: 'transparent',
                  color: '#38bdf8',
                  border: '1px dashed #38bdf8',
                  borderRadius: '8px',
                  padding: '8px 16px',
                  cursor: 'pointer',
                }}
              >
                + Add your first {activeTab === 'fdr' ? 'Fixed Deposit' : activeTab === 'asset' ? 'Physical Asset' : 'Account'}
              </button>
            </div>
          ) : (
            displayedAccounts.map((acc) => {
              const meta = getTypeMeta(acc.type);
              const entriesCount = getEntriesCountForAccount(acc.name);

              return (
                <div
                  key={acc.localId}
                  className="bank-account-card"
                  style={{ cursor: 'pointer' }}
                  onClick={() => setSelectedStatementAccount(acc)}
                  title="Click to view statement and transaction history"
                >
                  <div className="bank-account-card-main">
                    <div className="bank-account-info">
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <meta.Icon size={18} strokeWidth={ICON_STROKE} color={meta.color} style={{ flexShrink: 0 }} aria-hidden="true" />
                        <span className="bank-account-name">{acc.name}</span>
                        <span
                          style={{
                            fontSize: '0.66rem',
                            fontWeight: 750,
                            letterSpacing: '0.04em',
                            padding: '2px 7px',
                            borderRadius: '6px',
                            color: meta.color,
                            background: meta.bg,
                            border: `1px solid ${meta.color}40`,
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {meta.label}
                        </span>
                      </div>

                      <div className="bank-account-meta">
                        {acc.institution && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                            <Building2 size={12} strokeWidth={ICON_STROKE} aria-hidden="true" />
                            <span>{acc.institution}</span>
                          </span>
                        )}
                        {acc.accountNumber && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                            <Hash size={12} strokeWidth={ICON_STROKE} aria-hidden="true" />
                            <span>{acc.accountNumber}</span>
                          </span>
                        )}
                        {acc.maturityDate && (
                          <span style={{ color: '#a855f7', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                            <Clock size={12} strokeWidth={ICON_STROKE} aria-hidden="true" />
                            <span>Matures: {new Date(acc.maturityDate).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' })}</span>
                          </span>
                        )}
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                          <BarChart3 size={12} strokeWidth={ICON_STROKE} aria-hidden="true" />
                          <span>{entriesCount} entries</span>
                        </span>
                        {acc.documentUrl && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setViewingDocument({
                                url: acc.documentUrl,
                                name: acc.documentName || `${acc.name} Document`,
                                type: acc.documentType,
                              });
                            }}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              background: 'rgba(56, 189, 248, 0.12)',
                              color: '#38bdf8',
                              border: '1px solid rgba(56, 189, 248, 0.3)',
                              borderRadius: '6px',
                              padding: '2px 8px',
                              fontSize: '0.72rem',
                              fontWeight: 650,
                              cursor: 'pointer',
                            }}
                            title="View attached deed / memo"
                          >
                            <Paperclip size={12} strokeWidth={ICON_STROKE} aria-hidden="true" />
                            <span>{acc.documentName ? (acc.documentName.length > 16 ? acc.documentName.substring(0, 16) + '...' : acc.documentName) : 'Deed / Memo'}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="bank-account-right">
                      <span className="bank-account-amount">
                        {fmt(acc.balance)}
                      </span>
                    </div>
                  </div>

                  <div className="bank-account-action-row">
                    <span style={{ fontSize: '0.76rem', color: '#38bdf8', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                      <FileText size={13} strokeWidth={ICON_STROKE} aria-hidden="true" />
                      <span>Statement & history ›</span>
                    </span>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleOpenEditAccount(acc);
                      }}
                      className="bank-edit-balance-pill"
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                      aria-label={`Edit ${acc.name}`}
                    >
                      <Pencil size={12} strokeWidth={ICON_STROKE} aria-hidden="true" />
                      <span>Edit</span>
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* 4. Modal: Inter-Account Transfer */}
      {showTransferModal && (
        <div className="modal-overlay" onClick={() => setShowTransferModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '480px' }}>
            <div className="modal-header">
              <h2 className="modal-title">
                ⇄ Inter-Account Transfer
              </h2>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setShowTransferModal(false)}
                title="Close modal"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleExecuteTransfer} className="modal-form">
              <div className="modal-grid-2">
                <div className="form-item">
                  <label className="form-label" htmlFor="tf-from">
                    From Account
                  </label>
                  <select
                    id="tf-from"
                    value={transferForm.fromAccount}
                    onChange={(e) => setTransferForm({ ...transferForm, fromAccount: e.target.value })}
                    className="field"
                    required
                  >
                    <option value="">-- Select Source --</option>
                    {liquidAccounts.map((a) => (
                      <option key={a.localId} value={a.name}>
                        {a.name} ({fmt(a.balance)})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="form-item">
                  <label className="form-label" htmlFor="tf-to">
                    To Destination
                  </label>
                  <select
                    id="tf-to"
                    value={transferForm.toAccount}
                    onChange={(e) => setTransferForm({ ...transferForm, toAccount: e.target.value })}
                    className="field"
                    required
                  >
                    <option value="">-- Select Destination --</option>
                    <optgroup label="💳 Bank Accounts & Wallets">
                      {liquidAccounts
                        .filter((a) => a.name !== transferForm.fromAccount)
                        .map((a) => (
                          <option key={a.localId} value={a.name}>
                            {a.name} ({fmt(a.balance)})
                          </option>
                        ))}
                    </optgroup>
                    {fdrAccounts.length > 0 && (
                      <optgroup label="📜 Fixed Deposit & DPS Schemes">
                        {fdrAccounts
                          .filter((a) => a.name !== transferForm.fromAccount)
                          .map((a) => (
                            <option key={a.localId} value={a.name}>
                              {a.name} ({fmt(a.balance)})
                            </option>
                          ))}
                      </optgroup>
                    )}
                  </select>
                </div>
              </div>

              <div className="modal-grid-2">
                <div className="form-item">
                  <label className="form-label" htmlFor="tf-amt">
                    Amount (৳)
                  </label>
                  <input
                    id="tf-amt"
                    type="number"
                    min="0.01"
                    step="any"
                    placeholder="5000"
                    value={transferForm.amount}
                    onChange={(e) => setTransferForm({ ...transferForm, amount: e.target.value })}
                    className="field"
                    required
                  />
                </div>

                <div className="form-item">
                  <label className="form-label" htmlFor="tf-fee">
                    Transfer Fee (৳)
                  </label>
                  <input
                    id="tf-fee"
                    type="number"
                    min="0"
                    step="any"
                    placeholder="e.g. 75 for bKash"
                    value={transferForm.fee}
                    onChange={(e) => setTransferForm({ ...transferForm, fee: e.target.value })}
                    className="field"
                  />
                </div>
              </div>

              <div className="form-item">
                <label className="form-label" htmlFor="tf-date">
                  Transfer Date
                </label>
                <input
                  id="tf-date"
                  type="date"
                  value={transferForm.date}
                  onChange={(e) => setTransferForm({ ...transferForm, date: e.target.value })}
                  className="field"
                  required
                />
              </div>

              <div className="form-item">
                <label className="form-label" htmlFor="tf-note">
                  Note (optional)
                </label>
                <input
                  id="tf-note"
                  type="text"
                  placeholder="e.g. ATM cash withdrawal, bKash Add Money"
                  value={transferForm.note}
                  onChange={(e) => setTransferForm({ ...transferForm, note: e.target.value })}
                  className="field"
                />
              </div>

              <div className="modal-actions">
                <button
                  type="button"
                  onClick={() => setShowTransferModal(false)}
                  className="secondary"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="primary"
                  disabled={isTransferring}
                  style={{
                    fontWeight: 700,
                    background: 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)',
                    borderColor: '#f59e0b',
                  }}
                >
                  {isTransferring ? 'Processing...' : '⇄ Complete Transfer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 5. Modal: Add / Edit Account or Asset */}
      {showAddModal && (
        <div className="modal-overlay" onClick={() => setShowAddModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '520px' }}>
            <div className="modal-header">
              <h2 className="modal-title">
                {editingAccount ? `✏️ Edit "${editingAccount.name}"` : '➕ Add Account or Asset'}
              </h2>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setShowAddModal(false)}
                title="Close modal"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveAccount} className="modal-form">
              <div className="form-item">
                <label className="form-label" htmlFor="acc-name">
                  Account / Asset Name
                </label>
                <input
                  id="acc-name"
                  type="text"
                  placeholder="e.g. City Bank, bKash Personal, Gold 2 Bhori, BRAC DPS"
                  value={accountForm.name}
                  onChange={(e) => setAccountForm({ ...accountForm, name: e.target.value })}
                  className="field"
                  required
                  autoFocus
                />
              </div>

              <div className="modal-grid-2">
                <div className="form-item">
                  <label className="form-label" htmlFor="acc-type">
                    Classification / Type
                  </label>
                  <select
                    id="acc-type"
                    value={accountForm.type}
                    onChange={(e) => setAccountForm({ ...accountForm, type: e.target.value })}
                    className="field"
                  >
                    <option value="bank">🏦 Bank Account</option>
                    <option value="mfs">📱 Mobile Wallet (MFS)</option>
                    <option value="cash">💵 Cash in Hand</option>
                    <option value="fdr">📜 Fixed Deposit / DPS</option>
                    <option value="asset">🏆 Physical Asset (Gold/Land)</option>
                  </select>
                </div>

                <div className="form-item">
                  <label className="form-label" htmlFor="acc-balance">
                    Balance / Value (৳)
                  </label>
                  <input
                    id="acc-balance"
                    type="number"
                    step="any"
                    placeholder="0.00"
                    value={accountForm.balance}
                    onChange={(e) => setAccountForm({ ...accountForm, balance: e.target.value })}
                    className="field"
                    required
                  />
                </div>
              </div>

              <div className="modal-grid-2">
                <div className="form-item">
                  <label className="form-label" htmlFor="acc-inst">
                    Institution (optional)
                  </label>
                  <input
                    id="acc-inst"
                    type="text"
                    placeholder="e.g. City Bank, bKash"
                    value={accountForm.institution}
                    onChange={(e) => setAccountForm({ ...accountForm, institution: e.target.value })}
                    className="field"
                  />
                </div>

                <div className="form-item">
                  <label className="form-label" htmlFor="acc-number">
                    Account / Card Number
                  </label>
                  <input
                    id="acc-number"
                    type="text"
                    placeholder="e.g. ••4821 or 017•••••"
                    value={accountForm.accountNumber}
                    onChange={(e) => setAccountForm({ ...accountForm, accountNumber: e.target.value })}
                    className="field"
                  />
                </div>
              </div>

              {accountForm.type === 'fdr' && (
                <div className="form-item">
                  <label className="form-label" htmlFor="acc-maturity">
                    Maturity Date (for Fixed Deposit / DPS)
                  </label>
                  <input
                    id="acc-maturity"
                    type="date"
                    value={accountForm.maturityDate}
                    onChange={(e) => setAccountForm({ ...accountForm, maturityDate: e.target.value })}
                    className="field"
                  />
                </div>
              )}

              <div className="form-item">
                <label className="form-label" htmlFor="acc-notes">
                  Notes / Details (optional)
                </label>
                <input
                  id="acc-notes"
                  type="text"
                  placeholder="e.g. Interest rate 9.5%, located in safe locker"
                  value={accountForm.notes}
                  onChange={(e) => setAccountForm({ ...accountForm, notes: e.target.value })}
                  className="field"
                />
              </div>

              {/* Document / Deed / Memo Attachment */}
              <div className="form-item">
                <label className="form-label" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span>📜 Asset Document / Deed / Memo (optional)</span>
                  {accountForm.documentUrl && (
                    <span style={{ fontSize: '0.72rem', color: '#10b981', fontWeight: 600 }}>
                      ✓ Attached
                    </span>
                  )}
                </label>

                {accountForm.documentUrl ? (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      background: 'rgba(56, 189, 248, 0.06)',
                      border: '1px solid rgba(56, 189, 248, 0.25)',
                      borderRadius: '10px',
                      padding: '10px 14px',
                      gap: '12px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                      {accountForm.documentType?.includes('pdf') ? (
                        <div
                          style={{
                            width: '42px',
                            height: '42px',
                            borderRadius: '8px',
                            background: 'rgba(239, 68, 68, 0.15)',
                            color: '#f87171',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            fontSize: '1.2rem',
                            flexShrink: 0,
                          }}
                        >
                          📑
                        </div>
                      ) : (
                        <img
                          src={accountForm.documentUrl}
                          alt="Document Preview"
                          style={{
                            width: '42px',
                            height: '42px',
                            borderRadius: '8px',
                            objectFit: 'cover',
                            border: '1px solid rgba(255, 255, 255, 0.15)',
                            flexShrink: 0,
                          }}
                        />
                      )}
                      <div style={{ minWidth: 0 }}>
                        <div
                          style={{
                            fontSize: '0.82rem',
                            fontWeight: 700,
                            color: '#f8fafc',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {accountForm.documentName || 'Attached Document'}
                        </div>
                        <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
                          {accountForm.documentType?.includes('pdf') ? 'PDF Document' : 'Scanned Image / Receipt'}
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexShrink: 0 }}>
                      <button
                        type="button"
                        onClick={() =>
                          setViewingDocument({
                            url: accountForm.documentUrl,
                            name: accountForm.documentName || 'Document',
                            type: accountForm.documentType,
                          })
                        }
                        style={{
                          background: 'rgba(56, 189, 248, 0.12)',
                          color: '#38bdf8',
                          border: '1px solid rgba(56, 189, 248, 0.3)',
                          borderRadius: '8px',
                          padding: '6px 12px',
                          fontSize: '0.78rem',
                          fontWeight: 650,
                          cursor: 'pointer',
                        }}
                      >
                        👁️ View
                      </button>
                      <button
                        type="button"
                        onClick={handleRemoveDocument}
                        style={{
                          background: 'rgba(239, 68, 68, 0.1)',
                          color: '#f87171',
                          border: '1px solid rgba(239, 68, 68, 0.3)',
                          borderRadius: '8px',
                          padding: '6px 10px',
                          fontSize: '0.78rem',
                          fontWeight: 650,
                          cursor: 'pointer',
                        }}
                        title="Remove document"
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                ) : (
                  <label
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      border: '2px dashed #243046',
                      borderRadius: '10px',
                      padding: '16px 12px',
                      cursor: isUploadingDoc ? 'wait' : 'pointer',
                      background: 'rgba(15, 23, 42, 0.4)',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <input
                      type="file"
                      accept="image/*,application/pdf"
                      onChange={handleDocumentChange}
                      style={{ display: 'none' }}
                      disabled={isUploadingDoc}
                    />
                    <span style={{ fontSize: '1.4rem', marginBottom: '4px' }}>
                      {isUploadingDoc ? '⏳' : '📎'}
                    </span>
                    <span style={{ fontSize: '0.82rem', fontWeight: 650, color: '#cbd5e1' }}>
                      {isUploadingDoc ? 'Compressing document...' : 'Upload Memo / Deed / Receipt'}
                    </span>
                    <span style={{ fontSize: '0.7rem', color: '#64748b', marginTop: '2px', textAlign: 'center' }}>
                      PNG, JPG, or PDF (jeweler memos, hallmark cards, land deeds, FDR papers)
                    </span>
                  </label>
                )}
              </div>

              <div
                className="modal-actions"
                style={{
                  justifyContent: editingAccount ? 'space-between' : 'flex-end',
                  width: '100%',
                }}
              >
                {editingAccount ? (
                  <button
                    type="button"
                    onClick={() => handleDeleteAccount(editingAccount)}
                    style={{
                      color: '#f87171',
                      background: 'rgba(239, 68, 68, 0.1)',
                      border: '1px solid rgba(239, 68, 68, 0.3)',
                      padding: '8px 14px',
                      borderRadius: '8px',
                      fontSize: '0.82rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    🗑️ Delete Account
                  </button>
                ) : null}

                <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
                  <button
                    type="button"
                    onClick={() => setShowAddModal(false)}
                    className="secondary"
                    disabled={isSavingAccount || isUploadingDoc}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="primary"
                    disabled={isSavingAccount || isUploadingDoc}
                    style={{ fontWeight: 700 }}
                  >
                    {isSavingAccount ? (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <span className="spinner-sm" /> Saving...
                      </span>
                    ) : (
                      editingAccount ? 'Save Changes' : '+ Add Account'
                    )}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Full-Screen Loading Screen for Data & Document Processing */}
      {isSavingAccount && (
        <div
          className="modal-overlay"
          style={{
            zIndex: 1300,
            background: 'rgba(0, 0, 0, 0.75)',
            backdropFilter: 'blur(8px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <div
            style={{
              background: '#090d16',
              border: '1px solid #1e293b',
              borderRadius: '16px',
              padding: '30px 40px',
              textAlign: 'center',
              boxShadow: '0 25px 60px rgba(0, 0, 0, 0.9)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '16px',
              maxWidth: '360px',
              width: '90%',
            }}
          >
            <div className="spinner-lg" style={{ width: '46px', height: '46px' }} />
            <div>
              <div style={{ fontSize: '1.05rem', fontWeight: 800, color: '#f8fafc' }}>
                Saving Asset & Document...
              </div>
              <div style={{ fontSize: '0.8rem', color: '#94a3b8', marginTop: '6px', lineHeight: 1.4 }}>
                Encrypting data and synchronizing with your offline store
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 6. Statement & History Drawer Modal */}
      {selectedStatementAccount && (
        <div className="modal-overlay" onClick={() => setSelectedStatementAccount(null)}>
          <div
            className="modal"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '680px', maxHeight: '85vh', display: 'flex', flexDirection: 'column' }}
          >
            {/* Drawer Header */}
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span style={{ fontSize: '1.5rem' }}>{getTypeMeta(selectedStatementAccount.type).icon}</span>
                <div>
                  <h3 className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    {selectedStatementAccount.name}
                    <span
                      style={{
                        fontSize: '0.7rem',
                        padding: '1px 7px',
                        borderRadius: '5px',
                        color: getTypeMeta(selectedStatementAccount.type).color,
                        background: getTypeMeta(selectedStatementAccount.type).bg,
                      }}
                    >
                      {getTypeMeta(selectedStatementAccount.type).label}
                    </span>
                  </h3>
                  <p className="text-xs text-slate-400">
                    Current Balance: <strong style={{ color: '#38bdf8' }}>{fmt(selectedStatementAccount.balance)}</strong>
                    {selectedStatementAccount.accountNumber && ` • ${selectedStatementAccount.accountNumber}`}
                  </p>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <button
                  type="button"
                  onClick={() =>
                    navigate(
                      `/vault?search=${encodeURIComponent(
                        selectedStatementAccount.name
                      )}`
                    )
                  }
                  style={{
                    background: 'rgba(168, 85, 247, 0.12)',
                    color: '#c084fc',
                    border: '1px solid rgba(168, 85, 247, 0.3)',
                    borderRadius: '6px',
                    padding: '4px 10px',
                    fontSize: '0.74rem',
                    fontWeight: 650,
                    cursor: 'pointer',
                  }}
                  title="View encrypted PIN / password in Vault"
                >
                  🔐 Vault PINs
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedStatementAccount(null)}
                  className="text-slate-400 hover:text-white"
                >
                  ✕
                </button>
              </div>
            </div>

            {/* Inflow vs Outflow Mini-Summary */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                gap: '12px',
                padding: '12px 0',
                borderBottom: '1px solid #141a27',
              }}
            >
              <div style={{ background: '#090d15', padding: '10px 14px', borderRadius: '10px', border: '1px solid #1a2233' }}>
                <span style={{ fontSize: '0.72rem', color: '#34d399', fontWeight: 700, textTransform: 'uppercase' }}>
                  Total Inflow (+)
                </span>
                <div style={{ fontSize: '1.15rem', fontWeight: 800, color: '#34d399', marginTop: '3px' }}>
                  +{fmt(statementTotals.inflow)}
                </div>
              </div>

              <div style={{ background: '#090d15', padding: '10px 14px', borderRadius: '10px', border: '1px solid #1a2233' }}>
                <span style={{ fontSize: '0.72rem', color: '#f87171', fontWeight: 700, textTransform: 'uppercase' }}>
                  Total Outflow (−)
                </span>
                <div style={{ fontSize: '1.15rem', fontWeight: 800, color: '#f87171', marginTop: '3px' }}>
                  −{fmt(statementTotals.outflow)}
                </div>
              </div>
            </div>

            {/* Attached Asset Document Banner in Statement */}
            {selectedStatementAccount.documentUrl && (
              <div
                style={{
                  background: 'rgba(56, 189, 248, 0.05)',
                  border: '1px solid rgba(56, 189, 248, 0.25)',
                  borderRadius: '10px',
                  padding: '10px 14px',
                  margin: '12px 0 4px',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '12px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                  <span style={{ fontSize: '1.4rem' }}>
                    {selectedStatementAccount.documentType?.includes('pdf') ? '📑' : '🖼️'}
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#f8fafc', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {selectedStatementAccount.documentName || 'Attached Asset Document'}
                    </div>
                    <div style={{ fontSize: '0.7rem', color: '#38bdf8' }}>
                      {selectedStatementAccount.documentType?.includes('pdf') ? 'Verified PDF Document' : 'Original Scanned Memo / Deed'}
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexShrink: 0 }}>
                  <button
                    type="button"
                    onClick={() =>
                      setViewingDocument({
                        url: selectedStatementAccount.documentUrl,
                        name: selectedStatementAccount.documentName || 'Document',
                        type: selectedStatementAccount.documentType,
                      })
                    }
                    className="primary"
                    style={{ height: '34px', padding: '0 14px', fontSize: '0.8rem', borderRadius: '8px' }}
                  >
                    👁️ View Document
                  </button>
                </div>
              </div>
            )}

            {/* Filter Search inside Statement */}
            <div style={{ padding: '12px 0 8px' }}>
              <input
                type="text"
                placeholder="Search transactions inside this account..."
                value={statementSearch}
                onChange={(e) => setStatementSearch(e.target.value)}
                className="field w-full text-sm"
              />
            </div>

            {/* Statement Entries List */}
            <div style={{ overflowY: 'auto', flex: 1, paddingRight: '4px' }}>
              {statementEntries.length === 0 ? (
                <p className="text-sm text-slate-500 py-10 text-center">
                  No transaction records found for this account.
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {statementEntries.map((item) => (
                    <div
                      key={item.localId}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        background: '#090d15',
                        border: '1px solid #1a2233',
                        borderRadius: '10px',
                        padding: '10px 14px',
                      }}
                    >
                      <div>
                        <div style={{ fontSize: '0.92rem', fontWeight: 650, color: '#f8fafc' }}>
                          {item.displayLabel}
                        </div>
                        <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '3px' }}>
                          {item.formattedDate} · {item.category || item.type}
                        </div>
                      </div>

                      <div
                        style={{
                          fontSize: '1rem',
                          fontWeight: 750,
                          color: item.isExpense ? '#f87171' : '#34d399',
                        }}
                      >
                        {item.displaySign}
                        {fmt(item.amount)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Drawer Footer Actions */}
            <div className="flex justify-between items-center pt-3 border-t border-slate-800 mt-3">
              <span className="text-xs text-slate-500">
                Showing {statementEntries.length} transaction entries
              </span>
              <button
                type="button"
                onClick={() => setSelectedStatementAccount(null)}
                className="secondary px-4 py-1.5 text-xs rounded-lg"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 7. Modal: High-Res Document Lightbox Viewer */}
      {viewingDocument && (
        <div className="modal-overlay" onClick={() => setViewingDocument(null)} style={{ zIndex: 1100 }}>
          <div
            className="modal"
            onClick={(e) => e.stopPropagation()}
            style={{
              maxWidth: viewingDocument.type?.includes('pdf') ? '920px' : '720px',
              width: '95%',
              maxHeight: '92vh',
              display: 'flex',
              flexDirection: 'column',
              padding: '20px',
            }}
          >
            <div className="modal-header" style={{ marginBottom: '14px', paddingBottom: '10px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                <span style={{ fontSize: '1.2rem' }}>{viewingDocument.type?.includes('pdf') ? '📑' : '🖼️'}</span>
                <h3
                  className="modal-title"
                  style={{
                    fontSize: '1rem',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {viewingDocument.name || 'Asset Document'}
                </h3>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
                <a
                  href={viewingDocument.url}
                  download={viewingDocument.name || 'asset-document'}
                  className="secondary"
                  style={{
                    padding: '6px 14px',
                    borderRadius: '8px',
                    fontSize: '0.8rem',
                    textDecoration: 'none',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  📥 Download
                </a>
                <button
                  type="button"
                  className="modal-close-btn"
                  onClick={() => setViewingDocument(null)}
                  title="Close viewer"
                >
                  ✕
                </button>
              </div>
            </div>

            <div
              style={{
                flex: 1,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: '#04060a',
                borderRadius: '10px',
                border: '1px solid #141a27',
                padding: '10px',
                overflow: 'auto',
                minHeight: '350px',
              }}
            >
              {viewingDocument.type?.includes('pdf') ? (
                <iframe
                  src={viewingDocument.url}
                  title={viewingDocument.name || 'PDF Document'}
                  style={{ width: '100%', height: '70vh', border: 'none', borderRadius: '8px' }}
                />
              ) : (
                <img
                  src={viewingDocument.url}
                  alt={viewingDocument.name || 'Asset Document'}
                  style={{
                    maxWidth: '100%',
                    maxHeight: '75vh',
                    objectFit: 'contain',
                    borderRadius: '8px',
                    boxShadow: '0 8px 30px rgba(0, 0, 0, 0.7)',
                  }}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
