import { getExpenseDateKey, formatShortHumanDate, localTodayKey } from './dateFilters';
import { sumMoney } from './money';

function escapeCsvCell(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sortExpensesNewestFirst(expenses) {
  return [...expenses].sort((a, b) => {
    const keyA = getExpenseDateKey(a.date);
    const keyB = getExpenseDateKey(b.date);
    if (keyA !== keyB) return keyB.localeCompare(keyA);
    const timeA = new Date(a.clientUpdatedAt || a.createdAt || a.date).getTime() || 0;
    const timeB = new Date(b.clientUpdatedAt || b.createdAt || b.date).getTime() || 0;
    return timeB - timeA;
  });
}

/**
 * Exports currently filtered expenses to a UTF-8 BOM CSV file.
 */
export function exportExpensesToCSV(expenses, meta = {}) {
  const sorted = sortExpensesNewestFirst(expenses);
  const rows = [
    ['Date', 'Title', 'Category', 'Account', 'Amount (BDT)'],
    ...sorted.map((tx) => [
      getExpenseDateKey(tx.date) || '',
      tx.note || 'Expense',
      tx.category || 'General',
      tx.account || 'Cash in Hand',
      Number(tx.amount || 0).toFixed(2),
    ]),
  ];

  const totalAmount = sumMoney(sorted.map((tx) => tx.amount));
  rows.push([]);
  rows.push(['TOTAL', `${sorted.length} entries`, meta.categoryLabel || 'All Categories', meta.rangeText || 'All Time', totalAmount.toFixed(2)]);

  const csvBody = '\uFEFF' + rows.map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');
  const blob = new Blob([csvBody], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  // Phase 5B: use the user's local calendar date for the filename so it
  // matches the displayed date rather than the UTC date.
  const stamp = localTodayKey();
  a.href = url;
  a.download = `daily-ledger-expenses-${stamp}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Exports currently filtered expenses to PDF using a clean formatted print view (supports Unicode/Bangla & ৳).
 */
export function exportExpensesToPDF(expenses, meta = {}) {
  const sorted = sortExpensesNewestFirst(expenses);
  const totalAmount = sumMoney(sorted.map((tx) => tx.amount));
  const fmt = (n) => `৳${Number(n || 0).toLocaleString('en-IN')}`;
  const categories = Array.isArray(meta.categoryBreakdown) ? meta.categoryBreakdown : [];

  const filterSummaryParts = [
    `Date: ${meta.rangeText || 'All Time'}`,
    meta.categoryLabel && meta.categoryLabel !== 'All Categories' ? `Category: ${meta.categoryLabel}` : null,
    meta.searchQuery ? `Search: "${meta.searchQuery}"` : null,
  ].filter(Boolean);

  const categoryRowsHtml = categories.length > 0
    ? `
      <div class="section">
        <h2>Category Breakdown</h2>
        <table>
          <thead>
            <tr>
              <th>Category</th>
              <th class="num">Entries</th>
              <th class="num">Share</th>
              <th class="num">Total</th>
            </tr>
          </thead>
          <tbody>
            ${categories
              .map(
                (cat) => `
              <tr>
                <td>${escapeHtml(cat.label)}</td>
                <td class="num">${cat.count}</td>
                <td class="num">${cat.percent}%</td>
                <td class="num">${escapeHtml(fmt(cat.amount))}</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>`
    : '';

  const txRowsHtml = sorted
    .map((tx) => {
      const dateKey = getExpenseDateKey(tx.date);
      const formattedDate = formatShortHumanDate(dateKey) || dateKey;
      return `
        <tr>
          <td>${escapeHtml(formattedDate)}</td>
          <td>${escapeHtml(tx.note || 'Expense')}</td>
          <td>${escapeHtml(tx.category || 'General')}</td>
          <td>${escapeHtml(tx.account || 'Cash in Hand')}</td>
          <td class="num amount">${escapeHtml(fmt(tx.amount))}</td>
        </tr>`;
    })
    .join('');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Daily Ledger — Filtered Expense Report</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans Bengali", Arial, sans-serif;
      color: #0f172a;
      margin: 28px;
      font-size: 12px;
      line-height: 1.45;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      border-bottom: 2px solid #0f172a;
      padding-bottom: 12px;
      margin-bottom: 16px;
    }
    .brand { font-size: 20px; font-weight: 800; letter-spacing: -0.02em; }
    .sub { color: #475569; font-size: 11px; margin-top: 2px; }
    .meta { text-align: right; font-size: 11px; color: #334155; }
    .summary-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 10px;
      margin-bottom: 18px;
    }
    .summary-card {
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      padding: 10px 12px;
      background: #f8fafc;
    }
    .summary-label { font-size: 10px; text-transform: uppercase; color: #64748b; font-weight: 700; }
    .summary-value { font-size: 16px; font-weight: 800; margin-top: 3px; color: #0f172a; }
    .section { margin-bottom: 18px; }
    h2 { font-size: 13px; font-weight: 700; margin: 0 0 8px; color: #0f172a; }
    table { width: 100%; border-collapse: collapse; }
    th, td {
      padding: 7px 8px;
      border-bottom: 1px solid #e2e8f0;
      text-align: left;
      vertical-align: top;
    }
    th {
      background: #f1f5f9;
      font-size: 10.5px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #334155;
    }
    .num { text-align: right; white-space: nowrap; }
    .amount { font-weight: 700; }
    @media print {
      body { margin: 14px; }
      tr { page-break-inside: avoid; }
    }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <div class="brand">Daily Ledger — Expense Report</div>
      <div class="sub">${escapeHtml(filterSummaryParts.join('  |  '))}</div>
    </div>
    <div class="meta">
      <div>Generated: ${escapeHtml(new Date().toLocaleString('en-GB'))}</div>
    </div>
  </div>

  <div class="summary-grid">
    <div class="summary-card">
      <div class="summary-label">Total Filtered Expense</div>
      <div class="summary-value">${escapeHtml(fmt(totalAmount))}</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">Matching Entries</div>
      <div class="summary-value">${sorted.length}</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">Active Period</div>
      <div class="summary-value" style="font-size: 12px; padding-top: 3px;">${escapeHtml(meta.rangeText || 'All Time')}</div>
    </div>
  </div>

  ${categoryRowsHtml}

  <div class="section">
    <h2>Itemized Expenses</h2>
    <table>
      <thead>
        <tr>
          <th>Date</th>
          <th>Title</th>
          <th>Category</th>
          <th>Account</th>
          <th class="num">Amount</th>
        </tr>
      </thead>
      <tbody>
        ${txRowsHtml}
      </tbody>
    </table>
  </div>
</body>
</html>`;

  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  iframe.setAttribute('aria-hidden', 'true');
  document.body.appendChild(iframe);

  const frameDoc = iframe.contentWindow?.document;
  if (!frameDoc) {
    document.body.removeChild(iframe);
    return false;
  }

  frameDoc.open();
  frameDoc.write(html);
  frameDoc.close();

  setTimeout(() => {
    try {
      iframe.contentWindow.focus();
      iframe.contentWindow.print();
    } finally {
      setTimeout(() => {
        if (iframe.parentNode) {
          iframe.parentNode.removeChild(iframe);
        }
      }, 2000);
    }
  }, 150);

  return true;
}
