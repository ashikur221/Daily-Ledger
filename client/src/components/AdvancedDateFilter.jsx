import React from 'react';
import { CalendarDays, AlertCircle, X } from 'lucide-react';
import { ICON_STROKE } from './AppIcons';
import { QUICK_DATE_PRESETS } from '../utils/dateFilters';

/**
 * Advanced Expense Quick-Date Pills + Custom Date Range Picker with inclusive bounds and validation.
 */
export default function AdvancedDateFilter({
  preset,
  customStart,
  customEnd,
  dateRange,
  onChangePreset,
  onChangeCustomStart,
  onChangeCustomEnd,
  onResetDate,
}) {
  return (
    <div className="adv-date-filter">
      <div className="tx-filter-bar" role="group" aria-label="Filter expenses by date preset">
        {QUICK_DATE_PRESETS.map((opt) => (
          <button
            key={opt.id}
            type="button"
            className={`tx-filter-pill ${preset === opt.id ? 'active' : ''}`}
            onClick={() => onChangePreset(opt.id)}
          >
            {opt.id === 'custom' && (
              <CalendarDays size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
            )}
            <span>{opt.label}</span>
          </button>
        ))}

        {preset !== 'all' && (
          <button
            type="button"
            className="tx-filter-clear-btn"
            onClick={onResetDate}
            aria-label="Reset date filter to All Time"
          >
            <X size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
            <span>Reset Date</span>
          </button>
        )}
      </div>

      {preset === 'custom' && (
        <div className="adv-custom-range-box">
          <div className="adv-custom-range-grid">
            <div className="form-item">
              <label className="form-label" htmlFor="expenseFilterStart">
                Start Date (Inclusive)
              </label>
              <input
                id="expenseFilterStart"
                type="date"
                className="field"
                value={customStart}
                max={customEnd || undefined}
                onChange={(e) => onChangeCustomStart(e.target.value)}
              />
            </div>

            <div className="form-item">
              <label className="form-label" htmlFor="expenseFilterEnd">
                End Date (Inclusive)
              </label>
              <input
                id="expenseFilterEnd"
                type="date"
                className="field"
                value={customEnd}
                min={customStart || undefined}
                onChange={(e) => onChangeCustomEnd(e.target.value)}
              />
            </div>
          </div>

          {!dateRange?.isValid && dateRange?.error && (
            <div className="adv-date-error" role="alert">
              <AlertCircle size={15} strokeWidth={ICON_STROKE} aria-hidden="true" />
              <span>{dateRange.error}</span>
            </div>
          )}
        </div>
      )}

      <div className="adv-active-range-bar">
        <CalendarDays size={14} strokeWidth={ICON_STROKE} color="#38bdf8" aria-hidden="true" />
        <span>
          Active Range: <strong style={{ color: '#e2e8f0' }}>{dateRange?.label}</strong>
          {dateRange?.rangeText && dateRange.rangeText !== dateRange.label
            ? ` (${dateRange.rangeText})`
            : ''}
        </span>
      </div>
    </div>
  );
}
