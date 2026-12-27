/**
 * MediPics Cloudflare Worker — Zero-Knowledge E2EE Medical Vault API + Hardened Asset Proxy
 * All file names, folder names, DICOM metadata, and binary blobs arrive already encrypted
 * with AES-256-GCM by the browser. The server never sees plaintext medical data.
 */

const APP_VERSION = '1.0.0';
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB per encrypted blob
const SESSION_TTL_SECONDS = 60 * 60 * 24; // 24 hours
const SERVER_PBKDF2_ITERATIONS = 100_000;
const AUTH_RATE_LIMIT_MAX = 25;
const AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 min
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/i;

const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' blob: data:",
    "connect-src 'self'",
    "worker-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "manifest-src 'self'",
  ].join('; '),
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), geolocation=(), microphone=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  Vary: 'Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site',
};

function withSecurityHeaders(response, extraHeaders = {}) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return withSecurityHeaders(
    new Response(JSON.stringify(data), {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    }),
    extraHeaders
  );
}

function isLocalhost(url) {
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1';
}

function getSessionCookieName(url) {
  return isLocalhost(url) ? 'medipics_session' : '__Host-medipics_session';
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function buildSessionCookie(url, token, maxAge = SESSION_TTL_SECONDS) {
  const name = getSessionCookieName(url);
  if (isLocalhost(url)) {
    return `${name}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
  }
  return `${name}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function buildClearSessionCookie(url) {
  return buildSessionCookie(url, '', 0);
}

function toBase64Url(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function toHex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let hex = '';
  for (let i = 0; i < arr.length; i++) hex += arr[i].toString(16).padStart(2, '0');
  return hex;
}

async function sha256Hex(str) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return toHex(new Uint8Array(digest));
}

function randomBase64Url(len = 16) {
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function deriveServerVerifier(clientSecretB64OrHex, saltB64Url) {
  const encoder = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(clientSecretB64OrHex),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: fromBase64Url(saltB64Url),
      iterations: SERVER_PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    256
  );
  return toBase64Url(new Uint8Array(bits));
}

async function fakeSalt(usernameHash, label) {
  // Deterministic non-secret decoy salt to prevent username enumeration
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`medipics-decoy-v1:${label}:${usernameHash}`)
  );
  return toBase64Url(new Uint8Array(digest).slice(0, 16));
}

async function readJsonBody(request, maxBytes = 64 * 1024) {
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (contentLength > maxBytes) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  const text = await request.text();
  if (text.length > maxBytes) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  return JSON.parse(text);
}

function isValidString(val, minLen = 1, maxLen = 10_000) {
  return typeof val === 'string' && val.length >= minLen && val.length <= maxLen;
}

async function checkRateLimit(env, request, bucket) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const key = `${bucket}:${await sha256Hex(ip)}`;
  const now = Date.now();
  const row = await env.DB.prepare('SELECT count, reset_at FROM rate_limits WHERE key = ?')
    .bind(key)
    .first();

  if (!row || Number(row.reset_at) <= now) {
    await env.DB.prepare(
      'INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = 1, reset_at = excluded.reset_at'
    )
      .bind(key, now + AUTH_RATE_LIMIT_WINDOW_MS)
      .run();
    return true;
  }

  if (Number(row.count) >= AUTH_RATE_LIMIT_MAX) {
    return false;
  }

  await env.DB.prepare('UPDATE rate_limits SET count = count + 1 WHERE key = ?').bind(key).run();
  return true;
}

async function createSession(env, userId) {
  const rawToken = randomBase64Url(32);
  const tokenHash = await sha256Hex(rawToken);
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);
  await env.DB.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
  )
    .bind(tokenHash, userId, now.toISOString(), expires.toISOString())
    .run();
  return rawToken;
}

async function getAuthenticatedUser(env, request, url) {
  const cookies = parseCookies(request.headers.get('Cookie'));
  const token = cookies[getSessionCookieName(url)];
  if (!token || token.length < 16 || token.length > 256) return null;

  const tokenHash = await sha256Hex(token);
  const nowIso = new Date().toISOString();
  const row = await env.DB.prepare(
    `SELECT u.id, u.vault_salt, u.wrapped_vault_key, u.enc_profile, s.token_hash, s.expires_at
     FROM sessions s
     INNER JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  )
    .bind(tokenHash, nowIso)
    .first();

  if (!row) return null;
  return {
    userId: row.id,
    vaultSalt: row.vault_salt,
    wrappedVaultKey: row.wrapped_vault_key,
    encProfile: row.enc_profile || null,
    tokenHash: row.token_hash,
  };
}

async function deleteR2ObjectsInChunks(bucket, keys) {
  const chunkSize = 500;
  for (let i = 0; i < keys.length; i += chunkSize) {
    const chunk = keys.slice(i, i + chunkSize);
    if (chunk.length > 0) {
      await bucket.delete(chunk);
    }
  }
}

async function handleApi(request, env, url) {
  // Fetch Metadata Resource Isolation (CSRF defense)
  const secFetchSite = request.headers.get('Sec-Fetch-Site');
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return jsonResponse({ error: 'Cross-site requests are forbidden' }, 403);
  }

  const { pathname } = url;
  const method = request.method;

  // Health Check
  if (pathname === '/api/health' && method === 'GET') {
    try {
      await env.DB.prepare('SELECT 1 AS ok').first();
      const hasR2 = Boolean(env.VAULT && typeof env.VAULT.head === 'function');
      return jsonResponse({ ok: true, version: APP_VERSION, d1: true, r2: hasR2 });
    } catch (err) {
      console.error('Health check failed:', err);
      return jsonResponse({ ok: false, version: APP_VERSION, error: 'Database unavailable' }, 503);
    }
  }

  // Opportunistic expired session cleanup
  if (pathname === '/api/auth/login' || pathname === '/api/auth/register') {
    const allowed = await checkRateLimit(env, request, 'auth');
    if (!allowed) {
      return jsonResponse({ error: 'Zu viele Versuche. Bitte warte 15 Minuten.' }, 429);
    }
  }

  // POST /api/auth/challenge — anti-enumeration salt lookup
  if (pathname === '/api/auth/challenge' && method === 'POST') {
    const allowed = await checkRateLimit(env, request, 'challenge');
    if (!allowed) {
      return jsonResponse({ error: 'Zu viele Anfragen. Bitte kurz warten.' }, 429);
    }
    let body;
    try {
      body = await readJsonBody(request, 2048);
    } catch {
      return jsonResponse({ error: 'Ungültige Anfrage.' }, 400);
    }
    if (!isValidString(body.usernameHash, 64, 64) || !HEX64_RE.test(body.usernameHash)) {
      return jsonResponse({ error: 'Ungültige Benutzer-Kennung.' }, 400);
    }
    const user = await env.DB.prepare(
      'SELECT auth_salt, vault_salt FROM users WHERE username_hash = ?'
    )
      .bind(body.usernameHash.toLowerCase())
      .first();

    if (user) {
      return jsonResponse({ authSalt: user.auth_salt, vaultSalt: user.vault_salt });
    }
    return jsonResponse({
      authSalt: await fakeSalt(body.usernameHash.toLowerCase(), 'auth'),
      vaultSalt: await fakeSalt(body.usernameHash.toLowerCase(), 'vault'),
    });
  }

  // POST /api/auth/register
  if (pathname === '/api/auth/register' && method === 'POST') {
    let body;
    try {
      body = await readJsonBody(request, 16 * 1024);
    } catch {
      return jsonResponse({ error: 'Ungültige Anfrage.' }, 400);
    }

    const {
      usernameHash,
      authSalt,
      vaultSalt,
      authKeyHash,
      wrappedVaultKey,
      wrappedRecoveryKey,
      recoveryKeyHash,
      encProfile,
    } = body || {};

    if (
      !isValidString(usernameHash, 64, 64) ||
      !HEX64_RE.test(usernameHash) ||
      !isValidString(authSalt, 16, 64) ||
      !isValidString(vaultSalt, 16, 64) ||
      !isValidString(authKeyHash, 32, 128) ||
      !isValidString(wrappedVaultKey, 32, 4096) ||
      !isValidString(wrappedRecoveryKey, 32, 4096) ||
      !isValidString(recoveryKeyHash, 32, 128) ||
      (encProfile !== undefined && encProfile !== null && !isValidString(encProfile, 1, 4096))
    ) {
      return jsonResponse({ error: 'Unvollständige Registrierungsdaten.' }, 400);
    }

    const normalizedHash = usernameHash.toLowerCase();
    const existing = await env.DB.prepare('SELECT id FROM users WHERE username_hash = ?')
      .bind(normalizedHash)
      .first();
    if (existing) {
      return jsonResponse({ error: 'Dieser Benutzername ist bereits vergeben.' }, 409);
    }

    const userId = crypto.randomUUID();
    const serverSalt = randomBase64Url(16);
    const authVerifier = await deriveServerVerifier(authKeyHash, serverSalt);
    const recoveryVerifier = await deriveServerVerifier(recoveryKeyHash, serverSalt);
    const nowIso = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO users (
        id, username_hash, auth_salt, vault_salt, server_salt,
        auth_verifier, wrapped_vault_key, wrapped_recovery_key,
        recovery_verifier, enc_profile, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        userId,
        normalizedHash,
        authSalt,
        vaultSalt,
        serverSalt,
        authVerifier,
        wrappedVaultKey,
        wrappedRecoveryKey,
        recoveryVerifier,
        encProfile || null,
        nowIso,
        nowIso
      )
      .run();

    const sessionToken = await createSession(env, userId);
    return jsonResponse(
      {
        userId,
        vaultSalt,
        wrappedVaultKey,
        encProfile: encProfile || null,
      },
      201,
      { 'Set-Cookie': buildSessionCookie(url, sessionToken) }
    );
  }

  // POST /api/auth/login
  if (pathname === '/api/auth/login' && method === 'POST') {
    let body;
    try {
      body = await readJsonBody(request, 4096);
    } catch {
      return jsonResponse({ error: 'Ungültige Anfrage.' }, 400);
    }
    const { usernameHash, authKeyHash } = body || {};
    if (
      !isValidString(usernameHash, 64, 64) ||
      !HEX64_RE.test(usernameHash) ||
      !isValidString(authKeyHash, 32, 128)
    ) {
      return jsonResponse({ error: 'Benutzername oder Passwort ungültig.' }, 401);
    }

    const user = await env.DB.prepare(
      `SELECT id, server_salt, auth_verifier, vault_salt, wrapped_vault_key, enc_profile
       FROM users WHERE username_hash = ?`
    )
      .bind(usernameHash.toLowerCase())
      .first();

    if (!user) {
      // Spend equivalent CPU time to mitigate timing enumeration
      await deriveServerVerifier(authKeyHash, await fakeSalt(usernameHash.toLowerCase(), 'srv'));
      return jsonResponse({ error: 'Benutzername oder Passwort ungültig.' }, 401);
    }

    const candidate = await deriveServerVerifier(authKeyHash, user.server_salt);
    if (!constantTimeEqual(candidate, user.auth_verifier)) {
      return jsonResponse({ error: 'Benutzername oder Passwort ungültig.' }, 401);
    }

    // Prune expired sessions
    await env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?')
      .bind(new Date().toISOString())
      .run();

    const sessionToken = await createSession(env, user.id);
    return jsonResponse(
      {
        userId: user.id,
        vaultSalt: user.vault_salt,
        wrappedVaultKey: user.wrapped_vault_key,
        encProfile: user.enc_profile || null,
      },
      200,
      { 'Set-Cookie': buildSessionCookie(url, sessionToken) }
    );
  }

  // POST /api/auth/recover — fetch wrapped recovery key or complete password reset
  if (pathname === '/api/auth/recover' && method === 'POST') {
    const allowed = await checkRateLimit(env, request, 'recover');
    if (!allowed) {
      return jsonResponse({ error: 'Zu viele Versuche. Bitte warte 15 Minuten.' }, 429);
    }
    let body;
    try {
      body = await readJsonBody(request, 16 * 1024);
    } catch {
      return jsonResponse({ error: 'Ungültige Anfrage.' }, 400);
    }

    const { usernameHash, recoveryKeyHash, mode } = body || {};
    if (
      !isValidString(usernameHash, 64, 64) ||
      !HEX64_RE.test(usernameHash) ||
      !isValidString(recoveryKeyHash, 32, 128)
    ) {
      return jsonResponse({ error: 'Ungültige Wiederherstellungsdaten.' }, 400);
    }

    const user = await env.DB.prepare(
      `SELECT id, server_salt, recovery_verifier, wrapped_recovery_key
       FROM users WHERE username_hash = ?`
    )
      .bind(usernameHash.toLowerCase())
      .first();

    if (!user) {
      return jsonResponse({ error: 'Benutzer oder Wiederherstellungsschlüssel ungültig.' }, 401);
    }

    const candidate = await deriveServerVerifier(recoveryKeyHash, user.server_salt);
    if (!constantTimeEqual(candidate, user.recovery_verifier)) {
      return jsonResponse({ error: 'Benutzer oder Wiederherstellungsschlüssel ungültig.' }, 401);
    }

    if (mode === 'fetch') {
      return jsonResponse({ wrappedRecoveryKey: user.wrapped_recovery_key });
    }

    const { newAuthSalt, newVaultSalt, newAuthKeyHash, newWrappedVaultKey } = body || {};
    if (
      !isValidString(newAuthSalt, 16, 64) ||
      !isValidString(newVaultSalt, 16, 64) ||
      !isValidString(newAuthKeyHash, 32, 128) ||
      !isValidString(newWrappedVaultKey, 32, 4096)
    ) {
      return jsonResponse({ error: 'Ungültige neue Zugangsdaten.' }, 400);
    }

    const newServerSalt = randomBase64Url(16);
    const newAuthVerifier = await deriveServerVerifier(newAuthKeyHash, newServerSalt);
    const newRecoveryVerifier = await deriveServerVerifier(recoveryKeyHash, newServerSalt);
    const nowIso = new Date().toISOString();

    await env.DB.prepare(
      `UPDATE users
       SET auth_salt = ?, vault_salt = ?, server_salt = ?, auth_verifier = ?,
           recovery_verifier = ?, wrapped_vault_key = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(
        newAuthSalt,
        newVaultSalt,
        newServerSalt,
        newAuthVerifier,
        newRecoveryVerifier,
        newWrappedVaultKey,
        nowIso,
        user.id
      )
      .run();

    // Revoke all old sessions after password reset
    await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();
    const sessionToken = await createSession(env, user.id);

    return jsonResponse(
      { ok: true, userId: user.id, vaultSalt: newVaultSalt, wrappedVaultKey: newWrappedVaultKey },
      200,
      { 'Set-Cookie': buildSessionCookie(url, sessionToken) }
    );
  }

  // POST /api/auth/logout
  if (pathname === '/api/auth/logout' && method === 'POST') {
    const auth = await getAuthenticatedUser(env, request, url);
    if (auth) {
      await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(auth.tokenHash).run();
    }
    return jsonResponse({ ok: true }, 200, {
      'Set-Cookie': buildClearSessionCookie(url),
      'Clear-Site-Data': '"cookies", "storage", "cache"',
    });
  }

  // Authenticated routes below
  const auth = await getAuthenticatedUser(env, request, url);
  if (!auth) {
    return jsonResponse({ error: 'Nicht angemeldet.' }, 401);
  }

  // GET /api/auth/me
  if (pathname === '/api/auth/me' && method === 'GET') {
    return jsonResponse({
      authenticated: true,
      userId: auth.userId,
      vaultSalt: auth.vaultSalt,
      wrappedVaultKey: auth.wrappedVaultKey,
      encProfile: auth.encProfile,
    });
  }

  // PATCH /api/auth/profile — update encrypted profile or rotate password
  if (pathname === '/api/auth/profile' && method === 'PATCH') {
    let body;
    try {
      body = await readJsonBody(request, 16 * 1024);
    } catch {
      return jsonResponse({ error: 'Ungültige Anfrage.' }, 400);
    }
    const nowIso = new Date().toISOString();
    if (body.encProfile !== undefined) {
      if (body.encProfile !== null && !isValidString(body.encProfile, 1, 4096)) {
        return jsonResponse({ error: 'Ungültiges Profil.' }, 400);
      }
      await env.DB.prepare('UPDATE users SET enc_profile = ?, updated_at = ? WHERE id = ?')
        .bind(body.encProfile, nowIso, auth.userId)
        .run();
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ error: 'Keine Änderung angegeben.' }, 400);
  }

  // DELETE /api/auth/account — DSGVO Art. 17 complete deletion of D1 + R2 data
  if (pathname === '/api/auth/account' && method === 'DELETE') {
    let body;
    try {
      body = await readJsonBody(request, 4096);
    } catch {
      return jsonResponse({ error: 'Bestätigung erforderlich.' }, 400);
    }
    if (!isValidString(body?.authKeyHash, 32, 128)) {
      return jsonResponse({ error: 'Passwort-Bestätigung fehlt.' }, 400);
    }

    const user = await env.DB.prepare(
      'SELECT server_salt, auth_verifier FROM users WHERE id = ?'
    )
      .bind(auth.userId)
      .first();
    if (!user) return jsonResponse({ error: 'Konto nicht gefunden.' }, 404);

    const candidate = await deriveServerVerifier(body.authKeyHash, user.server_salt);
    if (!constantTimeEqual(candidate, user.auth_verifier)) {
      return jsonResponse({ error: 'Passwort ist nicht korrekt.' }, 403);
    }

    const fileRows = await env.DB.prepare('SELECT r2_key FROM files WHERE user_id = ?')
      .bind(auth.userId)
      .all();
    const r2Keys = (fileRows.results || []).map((r) => r.r2_key);
    await deleteR2ObjectsInChunks(env.VAULT, r2Keys);

    // Explicit deletes in case PRAGMA foreign_keys is off
    await env.DB.batch([
      env.DB.prepare('DELETE FROM files WHERE user_id = ?').bind(auth.userId),
      env.DB.prepare('DELETE FROM folders WHERE user_id = ?').bind(auth.userId),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(auth.userId),
      env.DB.prepare('DELETE FROM users WHERE id = ?').bind(auth.userId),
    ]);

    return jsonResponse({ ok: true, deletedFiles: r2Keys.length }, 200, {
      'Set-Cookie': buildClearSessionCookie(url),
      'Clear-Site-Data': '"cookies", "storage", "cache"',
    });
  }

  // GET /api/vault/tree
  if (pathname === '/api/vault/tree' && method === 'GET') {
    const [folderRes, fileRes] = await Promise.all([
      env.DB.prepare(
        `SELECT id, parent_id AS parentId, enc_meta AS encMeta, sort_order AS sortOrder,
                created_at AS createdAt, updated_at AS updatedAt
         FROM folders WHERE user_id = ? ORDER BY sort_order ASC, created_at ASC`
      )
        .bind(auth.userId)
        .all(),
      env.DB.prepare(
        `SELECT id, folder_id AS folderId, size_bytes AS sizeBytes, enc_meta AS encMeta,
                created_at AS createdAt, updated_at AS updatedAt
         FROM files WHERE user_id = ? ORDER BY created_at ASC`
      )
        .bind(auth.userId)
        .all(),
    ]);

    const files = fileRes.results || [];
    const totalBytes = files.reduce((sum, f) => sum + Number(f.sizeBytes || 0), 0);
    return jsonResponse({
      folders: folderRes.results || [],
      files,
      totalBytes,
    });
  }

  // POST /api/folders
  if (pathname === '/api/folders' && method === 'POST') {
    let body;
    try {
      body = await readJsonBody(request, 16 * 1024);
    } catch {
      return jsonResponse({ error: 'Ungültige Anfrage.' }, 400);
    }
    const { parentId = null, encMeta, sortOrder = 0 } = body || {};
    if (!isValidString(encMeta, 12, 8192)) {
      return jsonResponse({ error: 'Verschlüsselte Ordner-Metadaten fehlen.' }, 400);
    }
    if (parentId !== null) {
      if (!UUID_RE.test(parentId)) return jsonResponse({ error: 'Ungültiger Eltern-Ordner.' }, 400);
      const parent = await env.DB.prepare('SELECT id FROM folders WHERE id = ? AND user_id = ?')
        .bind(parentId, auth.userId)
        .first();
      if (!parent) return jsonResponse({ error: 'Eltern-Ordner nicht gefunden.' }, 404);
    }

    const id = body.id && UUID_RE.test(body.id) ? body.id : crypto.randomUUID();
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO folders (id, user_id, parent_id, enc_meta, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, auth.userId, parentId, encMeta, Number(sortOrder) || 0, nowIso, nowIso)
      .run();

    return jsonResponse(
      { id, parentId, encMeta, sortOrder: Number(sortOrder) || 0, createdAt: nowIso, updatedAt: nowIso },
      201
    );
  }

  // PATCH /api/folders/:id
  const folderMatch = pathname.match(/^\/api\/folders\/([^/]+)$/);
  if (folderMatch && method === 'PATCH') {
    const folderId = folderMatch[1];
    if (!UUID_RE.test(folderId)) return jsonResponse({ error: 'Ungültige Ordner-ID.' }, 400);

    const existing = await env.DB.prepare(
      'SELECT id, parent_id, enc_meta, sort_order FROM folders WHERE id = ? AND user_id = ?'
    )
      .bind(folderId, auth.userId)
      .first();
    if (!existing) return jsonResponse({ error: 'Ordner nicht gefunden.' }, 404);

    let body;
    try {
      body = await readJsonBody(request, 16 * 1024);
    } catch {
      return jsonResponse({ error: 'Ungültige Anfrage.' }, 400);
    }

    let nextParentId = existing.parent_id;
    if (body.parentId !== undefined) {
      if (body.parentId === null || body.parentId === '') {
        nextParentId = null;
      } else {
        if (!UUID_RE.test(body.parentId)) return jsonResponse({ error: 'Ungültiger Ziel-Ordner.' }, 400);
        if (body.parentId === folderId) {
          return jsonResponse({ error: 'Ein Ordner kann nicht in sich selbst verschoben werden.' }, 400);
        }
        // Walk ancestors to prevent hierarchy cycles
        const allFolders = await env.DB.prepare(
          'SELECT id, parent_id FROM folders WHERE user_id = ?'
        )
          .bind(auth.userId)
          .all();
        const parentMap = new Map((allFolders.results || []).map((f) => [f.id, f.parent_id]));
        if (!parentMap.has(body.parentId)) {
          return jsonResponse({ error: 'Ziel-Ordner nicht gefunden.' }, 404);
        }
        let cursor = body.parentId;
        const visited = new Set();
        while (cursor) {
          if (cursor === folderId) {
            return jsonResponse(
              { error: 'Ein Ordner kann nicht in einen eigenen Unterordner verschoben werden.' },
              400
            );
          }
          if (visited.has(cursor)) break;
          visited.add(cursor);
          cursor = parentMap.get(cursor) || null;
        }
        nextParentId = body.parentId;
      }
    }

    const nextEncMeta = body.encMeta !== undefined ? body.encMeta : existing.enc_meta;
    if (!isValidString(nextEncMeta, 12, 8192)) {
      return jsonResponse({ error: 'Ungültige Metadaten.' }, 400);
    }
    const nextSortOrder =
      body.sortOrder !== undefined ? Number(body.sortOrder) || 0 : existing.sort_order;
    const nowIso = new Date().toISOString();

    await env.DB.prepare(
      'UPDATE folders SET parent_id = ?, enc_meta = ?, sort_order = ?, updated_at = ? WHERE id = ? AND user_id = ?'
    )
      .bind(nextParentId, nextEncMeta, nextSortOrder, nowIso, folderId, auth.userId)
      .run();

    return jsonResponse({
      id: folderId,
      parentId: nextParentId,
      encMeta: nextEncMeta,
      sortOrder: nextSortOrder,
      updatedAt: nowIso,
    });
  }

  // DELETE /api/folders/:id — recursive delete of subtree & R2 objects
  if (folderMatch && method === 'DELETE') {
    const folderId = folderMatch[1];
    if (!UUID_RE.test(folderId)) return jsonResponse({ error: 'Ungültige Ordner-ID.' }, 400);

    const existing = await env.DB.prepare('SELECT id FROM folders WHERE id = ? AND user_id = ?')
      .bind(folderId, auth.userId)
      .first();
    if (!existing) return jsonResponse({ error: 'Ordner nicht gefunden.' }, 404);

    const subtreeRes = await env.DB.prepare(
      `WITH RECURSIVE subtree(id) AS (
         SELECT id FROM folders WHERE id = ? AND user_id = ?
         UNION ALL
         SELECT f.id FROM folders f
         INNER JOIN subtree s ON f.parent_id = s.id
         WHERE f.user_id = ?
       )
       SELECT id FROM subtree`
    )
      .bind(folderId, auth.userId, auth.userId)
      .all();

    const folderIds = (subtreeRes.results || []).map((r) => r.id);
    if (folderIds.length === 0) return jsonResponse({ deletedFolders: 0, deletedFiles: 0 });

    const placeholders = folderIds.map(() => '?').join(',');
    const fileRes = await env.DB.prepare(
      `SELECT id, r2_key FROM files WHERE user_id = ? AND folder_id IN (${placeholders})`
    )
      .bind(auth.userId, ...folderIds)
      .all();

    const r2Keys = (fileRes.results || []).map((r) => r.r2_key);
    await deleteR2ObjectsInChunks(env.VAULT, r2Keys);

    await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM files WHERE user_id = ? AND folder_id IN (${placeholders})`
      ).bind(auth.userId, ...folderIds),
      env.DB.prepare(`DELETE FROM folders WHERE user_id = ? AND id IN (${placeholders})`).bind(
        auth.userId,
        ...folderIds
      ),
    ]);

    return jsonResponse({ deletedFolders: folderIds.length, deletedFiles: r2Keys.length });
  }

  // POST /api/files — upload encrypted binary blob
  if (pathname === '/api/files' && method === 'POST') {
    const encMetaHeader = request.headers.get('X-Enc-Meta');
    const folderIdHeader = request.headers.get('X-Folder-Id');
    const contentLength = Number(request.headers.get('Content-Length') || 0);

    if (!encMetaHeader || encMetaHeader.length > 12_000) {
      return jsonResponse({ error: 'Verschlüsselte Datei-Metadaten fehlen.' }, 400);
    }
    if (contentLength > MAX_FILE_BYTES) {
      return jsonResponse({ error: 'Datei überschreitet das Limit von 50 MB.' }, 413);
    }

    let folderId = null;
    if (folderIdHeader && folderIdHeader.trim() !== '') {
      folderId = folderIdHeader.trim();
      if (!UUID_RE.test(folderId)) return jsonResponse({ error: 'Ungültige Ordner-ID.' }, 400);
      const folder = await env.DB.prepare('SELECT id FROM folders WHERE id = ? AND user_id = ?')
        .bind(folderId, auth.userId)
        .first();
      if (!folder) return jsonResponse({ error: 'Ziel-Ordner nicht gefunden.' }, 404);
    }

    const blob = await request.arrayBuffer();
    if (blob.byteLength < 28) {
      return jsonResponse({ error: 'Ungültiger verschlüsselter Datei-Inhalt.' }, 400);
    }
    if (blob.byteLength > MAX_FILE_BYTES) {
      return jsonResponse({ error: 'Datei überschreitet das Limit von 50 MB.' }, 413);
    }

    const fileId = crypto.randomUUID();
    const r2Key = `u/${auth.userId}/${fileId}.enc`;
    const nowIso = new Date().toISOString();

    await env.VAULT.put(r2Key, blob, {
      httpMetadata: { contentType: 'application/octet-stream' },
    });

    try {
      await env.DB.prepare(
        `INSERT INTO files (id, user_id, folder_id, r2_key, size_bytes, enc_meta, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(fileId, auth.userId, folderId, r2Key, blob.byteLength, encMetaHeader, nowIso, nowIso)
        .run();
    } catch (err) {
      // Roll back R2 object on D1 insert failure
      await env.VAULT.delete(r2Key).catch(() => {});
      throw err;
    }

    return jsonResponse(
      {
        id: fileId,
        folderId,
        sizeBytes: blob.byteLength,
        encMeta: encMetaHeader,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      201
    );
  }

  // GET /api/files/:id/blob
  const fileBlobMatch = pathname.match(/^\/api\/files\/([^/]+)\/blob$/);
  if (fileBlobMatch && method === 'GET') {
    const fileId = fileBlobMatch[1];
    if (!UUID_RE.test(fileId)) return jsonResponse({ error: 'Ungültige Datei-ID.' }, 400);

    const row = await env.DB.prepare(
      'SELECT r2_key, size_bytes FROM files WHERE id = ? AND user_id = ?'
    )
      .bind(fileId, auth.userId)
      .first();
    if (!row) return jsonResponse({ error: 'Datei nicht gefunden.' }, 404);

    const obj = await env.VAULT.get(row.r2_key);
    if (!obj) return jsonResponse({ error: 'Verschlüsseltes Objekt nicht gefunden.' }, 404);

    return withSecurityHeaders(
      new Response(obj.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(obj.size),
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      })
    );
  }

  // PATCH / DELETE /api/files/:id
  const fileMatch = pathname.match(/^\/api\/files\/([^/]+)$/);
  if (fileMatch && method === 'PATCH') {
    const fileId = fileMatch[1];
    if (!UUID_RE.test(fileId)) return jsonResponse({ error: 'Ungültige Datei-ID.' }, 400);

    const existing = await env.DB.prepare(
      'SELECT id, folder_id, enc_meta FROM files WHERE id = ? AND user_id = ?'
    )
      .bind(fileId, auth.userId)
      .first();
    if (!existing) return jsonResponse({ error: 'Datei nicht gefunden.' }, 404);

    let body;
    try {
      body = await readJsonBody(request, 16 * 1024);
    } catch {
      return jsonResponse({ error: 'Ungültige Anfrage.' }, 400);
    }

    let nextFolderId = existing.folder_id;
    if (body.folderId !== undefined) {
      if (body.folderId === null || body.folderId === '') {
        nextFolderId = null;
      } else {
        if (!UUID_RE.test(body.folderId)) return jsonResponse({ error: 'Ungültiger Ordner.' }, 400);
        const folder = await env.DB.prepare('SELECT id FROM folders WHERE id = ? AND user_id = ?')
          .bind(body.folderId, auth.userId)
          .first();
        if (!folder) return jsonResponse({ error: 'Ziel-Ordner nicht gefunden.' }, 404);
        nextFolderId = body.folderId;
      }
    }

    const nextEncMeta = body.encMeta !== undefined ? body.encMeta : existing.enc_meta;
    if (!isValidString(nextEncMeta, 12, 12_000)) {
      return jsonResponse({ error: 'Ungültige Metadaten.' }, 400);
    }
    const nowIso = new Date().toISOString();

    await env.DB.prepare(
      'UPDATE files SET folder_id = ?, enc_meta = ?, updated_at = ? WHERE id = ? AND user_id = ?'
    )
      .bind(nextFolderId, nextEncMeta, nowIso, fileId, auth.userId)
      .run();

    return jsonResponse({ id: fileId, folderId: nextFolderId, encMeta: nextEncMeta, updatedAt: nowIso });
  }

  if (fileMatch && method === 'DELETE') {
    const fileId = fileMatch[1];
    if (!UUID_RE.test(fileId)) return jsonResponse({ error: 'Ungültige Datei-ID.' }, 400);

    const existing = await env.DB.prepare(
      'SELECT id, r2_key FROM files WHERE id = ? AND user_id = ?'
    )
      .bind(fileId, auth.userId)
      .first();
    if (!existing) return jsonResponse({ error: 'Datei nicht gefunden.' }, 404);

    await env.VAULT.delete(existing.r2_key);
    await env.DB.prepare('DELETE FROM files WHERE id = ? AND user_id = ?')
      .bind(fileId, auth.userId)
      .run();

    return jsonResponse({ ok: true });
  }

  return jsonResponse({ error: 'Endpoint nicht gefunden.' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        console.error('API Error:', err);
        return jsonResponse({ error: 'Interner Serverfehler.' }, 500);
      }
    }

    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      const assetRes = await env.ASSETS.fetch(request);
      const extra = {};
      if (url.pathname === '/' || url.pathname.endsWith('.html') || url.pathname === '/sw.js') {
        extra['Cache-Control'] = 'no-cache';
      }
      return withSecurityHeaders(assetRes, extra);
    }

    return withSecurityHeaders(new Response('Not Found', { status: 404 }));
  },
};
