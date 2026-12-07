const STARTUP_MARKS = {};

export function markStartup(name, detail = undefined) {
  try {
    if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
      performance.mark(name, detail !== undefined ? { detail } : undefined);
    }
    const now = typeof performance !== 'undefined' ? Math.round(performance.now() * 10) / 10 : Date.now();
    STARTUP_MARKS[name] = { t: now, detail };
    if (typeof window !== 'undefined') {
      window.__DAILY_LEDGER_STARTUP__ = STARTUP_MARKS;
    }
  } catch {
    // Never let instrumentation affect startup
  }
}

export function getStartupMarks() {
  return { ...STARTUP_MARKS };
}
