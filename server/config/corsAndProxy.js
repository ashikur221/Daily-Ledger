/**
 * Parse and validate comma-separated CLIENT_ORIGIN values into normalized exact origins.
 * Rejects wildcards and malformed URLs.
 */
function parseAllowedOrigins(rawOrigin, nodeEnv = process.env.NODE_ENV) {
  const raw = typeof rawOrigin === 'string' ? rawOrigin.trim() : '';
  if (!raw) {
    return nodeEnv === 'production' ? [] : ['http://localhost:5173'];
  }

  const allowed = [];
  for (const part of raw.split(',')) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate.includes('*')) {
      console.warn('[CORS] Ignoring wildcard origin entry (not allowed with credentials)');
      continue;
    }
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        console.warn('[CORS] Ignoring non-HTTP(S) origin entry');
        continue;
      }
      if (!allowed.includes(parsed.origin)) {
        allowed.push(parsed.origin);
      }
    } catch {
      console.warn('[CORS] Ignoring malformed origin entry');
    }
  }
  return allowed;
}

/**
 * Build credentialed CORS options using exact-origin matching.
 */
function createCorsOptions(allowedOrigins) {
  const allowSet = new Set(Array.isArray(allowedOrigins) ? allowedOrigins : []);
  return {
    origin(requestOrigin, callback) {
      // Allow requests without an Origin header (server-to-server, CLI, health checks)
      if (!requestOrigin) {
        return callback(null, true);
      }
      if (allowSet.has(requestOrigin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
  };
}

/**
 * Configure Express trust proxy narrowly for Render's single-hop load balancer in production.
 */
function configureTrustProxy(app, nodeEnv = process.env.NODE_ENV) {
  if (nodeEnv === 'production') {
    app.set('trust proxy', 1);
  }
}

module.exports = {
  parseAllowedOrigins,
  createCorsOptions,
  configureTrustProxy,
};
