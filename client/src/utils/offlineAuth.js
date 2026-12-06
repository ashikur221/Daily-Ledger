export const OFFLINE_VERIFIER_KEY = 'daily_ledger_offline_verifier';
const THROTTLE_STORAGE_KEY = 'daily_ledger_offline_throttle';

export const OFFLINE_KDF_CONFIG = Object.freeze({
  version: 1,
  algorithm: 'PBKDF2-SHA256',
  hash: 'SHA-256',
  iterations: 600000,
  saltBytes: 16,
  verifierBytes: 32,
});

export const LEGACY_OFFLINE_VERIFIER_MESSAGE =
  "Offline sign-in isn't set up on this device yet. Please sign in online once with 'Remember me' enabled.";

// In-memory throttle map + sessionStorage mirror (friction only; not a strong security boundary)
const memoryThrottle = new Map();

export function normalizeOfflineEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function constantTimeEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function deriveVerifierBytes(password, saltBytes, iterations = OFFLINE_KDF_CONFIG.iterations) {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Web Crypto API is unavailable in this browser environment.');
  }
  const encoder = new TextEncoder();
  const keyMaterial = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await globalThis.crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations,
      hash: OFFLINE_KDF_CONFIG.hash,
    },
    keyMaterial,
    OFFLINE_KDF_CONFIG.verifierBytes * 8
  );
  return new Uint8Array(bits);
}

function minimizeUserForOfflineCache(user) {
  const email = normalizeOfflineEmail(user?.email);
  const id = user?._id || user?.id || null;
  return {
    _id: id,
    id,
    name: String(user?.name || ''),
    email,
    // Offline sessions must never be granted admin privileges from localStorage
    role: 'member',
  };
}

function readThrottleStore() {
  try {
    const raw = sessionStorage.getItem(THROTTLE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function writeThrottleStore(store) {
  try {
    sessionStorage.setItem(THROTTLE_STORAGE_KEY, JSON.stringify(store));
  } catch {}
}

function getThrottleEntry(normEmail) {
  const mem = memoryThrottle.get(normEmail) || { failures: 0, lockedUntil: 0 };
  const store = readThrottleStore();
  const sess = store[normEmail] || { failures: 0, lockedUntil: 0 };
  return {
    failures: Math.max(mem.failures || 0, sess.failures || 0),
    lockedUntil: Math.max(mem.lockedUntil || 0, sess.lockedUntil || 0),
  };
}

function recordThrottleFailure(normEmail) {
  const prev = getThrottleEntry(normEmail);
  const failures = prev.failures + 1;
  let lockedUntil = prev.lockedUntil;
  if (failures >= 5) {
    const exponent = Math.min(failures - 5, 3); // 15s, 30s, 60s, 120s
    const cooldownMs = 15000 * (2 ** exponent);
    lockedUntil = Date.now() + cooldownMs;
  }
  const next = { failures, lockedUntil };
  memoryThrottle.set(normEmail, next);
  const store = readThrottleStore();
  store[normEmail] = next;
  writeThrottleStore(store);
  return next;
}

export function clearOfflineThrottle(email) {
  const normEmail = normalizeOfflineEmail(email);
  if (!normEmail) return;
  memoryThrottle.delete(normEmail);
  const store = readThrottleStore();
  if (store[normEmail]) {
    delete store[normEmail];
    writeThrottleStore(store);
  }
}

export function getOfflineVerifier(email = null) {
  try {
    const raw = localStorage.getItem(OFFLINE_VERIFIER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      parsed.version !== OFFLINE_KDF_CONFIG.version ||
      parsed.algorithm !== OFFLINE_KDF_CONFIG.algorithm ||
      !parsed.iterations ||
      !parsed.email ||
      !parsed.salt ||
      !parsed.verifier ||
      !parsed.user
    ) {
      return null;
    }
    if (email && normalizeOfflineEmail(email) !== normalizeOfflineEmail(parsed.email)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function saveOfflineVerifier(email, password, user) {
  const normEmail = normalizeOfflineEmail(email || user?.email);
  if (!normEmail || !password) {
    throw new Error('Email and password are required to create an offline verifier.');
  }
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(OFFLINE_KDF_CONFIG.saltBytes));
  const verifierBytes = await deriveVerifierBytes(password, salt, OFFLINE_KDF_CONFIG.iterations);
  const record = {
    version: OFFLINE_KDF_CONFIG.version,
    algorithm: OFFLINE_KDF_CONFIG.algorithm,
    iterations: OFFLINE_KDF_CONFIG.iterations,
    email: normEmail,
    salt: bytesToBase64(salt),
    verifier: bytesToBase64(verifierBytes),
    user: minimizeUserForOfflineCache(user),
    updatedAt: new Date().toISOString(),
  };
  localStorage.setItem(OFFLINE_VERIFIER_KEY, JSON.stringify(record));
  clearOfflineThrottle(normEmail);
  return record;
}

export function removeOfflineVerifier(email = null) {
  try {
    if (!email) {
      localStorage.removeItem(OFFLINE_VERIFIER_KEY);
      return;
    }
    const existing = getOfflineVerifier();
    if (!existing || normalizeOfflineEmail(existing.email) === normalizeOfflineEmail(email)) {
      localStorage.removeItem(OFFLINE_VERIFIER_KEY);
    }
  } catch {}
}

export async function verifyOfflinePassword(email, password) {
  const normEmail = normalizeOfflineEmail(email);
  if (!normEmail) {
    throw new Error('Please enter your email address.');
  }
  if (!password) {
    throw new Error('Please enter your password to sign in offline.');
  }

  const record = getOfflineVerifier(normEmail);
  if (!record) {
    throw new Error(LEGACY_OFFLINE_VERIFIER_MESSAGE);
  }

  const throttle = getThrottleEntry(normEmail);
  const now = Date.now();
  if (throttle.lockedUntil > now) {
    const waitSec = Math.max(1, Math.ceil((throttle.lockedUntil - now) / 1000));
    throw new Error(`Too many failed offline attempts. Please wait ${waitSec}s and try again.`);
  }

  const saltBytes = base64ToBytes(record.salt);
  const expectedBytes = base64ToBytes(record.verifier);
  const actualBytes = await deriveVerifierBytes(password, saltBytes, Number(record.iterations));

  if (!constantTimeEqual(actualBytes, expectedBytes)) {
    const updatedThrottle = recordThrottleFailure(normEmail);
    if (updatedThrottle.lockedUntil > Date.now()) {
      const waitSec = Math.max(1, Math.ceil((updatedThrottle.lockedUntil - Date.now()) / 1000));
      throw new Error(`Incorrect password. Offline sign-in paused for ${waitSec}s.`);
    }
    throw new Error('Incorrect email or password for offline sign-in.');
  }

  clearOfflineThrottle(normEmail);
  return {
    user: minimizeUserForOfflineCache(record.user),
    isOfflineSession: true,
  };
}
