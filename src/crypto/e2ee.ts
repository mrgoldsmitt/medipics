/**
 * MediPics Zero-Knowledge Client-Side Encryption Engine (Standard Web Crypto API)
 * - PBKDF2-SHA256 (310,000 iterations) derives separate Auth-Hash and Key-Encryption-Key (KEK)
 * - Random 256-bit Vault Master Key (VMK) encrypts all files, folder names, and metadata
 * - Recovery Key wraps VMK independently so password resets never lose encrypted data
 * - AES-256-GCM with fresh 12-byte random IV per encrypted payload
 */

const PBKDF2_ITERATIONS = 310_000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(str: string): Uint8Array<ArrayBuffer> {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function randomSalt(length = 16): string {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  return toHex(new Uint8Array(digest));
}

export async function hashUsername(username: string): Promise<string> {
  const normalized = username.trim().toLowerCase();
  return sha256Hex(`medipics-user-v1:${normalized}`);
}

export async function deriveAuthAndKek(
  password: string,
  authSaltB64: string,
  vaultSaltB64: string
): Promise<{ authKeyHash: string; kek: CryptoKey }> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits', 'deriveKey']
  );

  const [authBits, kek] = await Promise.all([
    crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: fromBase64Url(authSaltB64),
        iterations: PBKDF2_ITERATIONS,
        hash: 'SHA-256',
      },
      baseKey,
      256
    ),
    crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: fromBase64Url(vaultSaltB64),
        iterations: PBKDF2_ITERATIONS,
        hash: 'SHA-256',
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['wrapKey', 'unwrapKey', 'encrypt', 'decrypt']
    ),
  ]);

  return {
    authKeyHash: toBase64Url(new Uint8Array(authBits)),
    kek,
  };
}

export async function generateVaultMasterKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

export function generateRecoveryKey(): string {
  const bytes = new Uint8Array(16); // 128-bit high-entropy key formatted nicely
  crypto.getRandomValues(bytes);
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Base32 without 0/O/1/I
  let chars = '';
  for (let i = 0; i < bytes.length; i++) {
    chars += alphabet[bytes[i] % alphabet.length];
  }
  // 4 extra random chars for 160-bit total display format (5 groups of 4 = 20 chars)
  const extra = new Uint8Array(4);
  crypto.getRandomValues(extra);
  for (let i = 0; i < extra.length; i++) {
    chars += alphabet[extra[i] % alphabet.length];
  }
  return chars.match(/.{1,4}/g)?.join('-') || chars;
}

export async function deriveRecoveryCredentials(
  recoveryKey: string,
  saltLabel = 'medipics-recovery-v1'
): Promise<{ recoveryKeyHash: string; recoveryKek: CryptoKey }> {
  const normalized = recoveryKey.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(normalized),
    { name: 'PBKDF2' },
    false,
    ['deriveBits', 'deriveKey']
  );
  const saltBytes = textEncoder.encode(saltLabel);
  const [hashBits, recoveryKek] = await Promise.all([
    crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: 150_000,
        hash: 'SHA-256',
      },
      baseKey,
      256
    ),
    crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: textEncoder.encode(`${saltLabel}:kek`),
        iterations: 150_000,
        hash: 'SHA-256',
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['wrapKey', 'unwrapKey']
    ),
  ]);
  return {
    recoveryKeyHash: toBase64Url(new Uint8Array(hashBits)),
    recoveryKek,
  };
}

export async function wrapVaultKey(vmk: CryptoKey, wrappingKey: CryptoKey): Promise<string> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const wrapped = await crypto.subtle.wrapKey('raw', vmk, wrappingKey, {
    name: 'AES-GCM',
    iv,
  });
  const combined = new Uint8Array(iv.length + wrapped.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(wrapped), iv.length);
  return toBase64Url(combined);
}

export async function unwrapVaultKey(wrappedB64: string, wrappingKey: CryptoKey): Promise<CryptoKey> {
  const combined = fromBase64Url(wrappedB64);
  if (combined.length < 28) {
    throw new Error('Ungültiges Schlüsselformat.');
  }
  const iv = combined.subarray(0, 12);
  const cipher = combined.subarray(12);
  return crypto.subtle.unwrapKey(
    'raw',
    cipher,
    wrappingKey,
    { name: 'AES-GCM', iv },
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

export async function encryptJson(obj: unknown, vmk: CryptoKey): Promise<string> {
  const plaintext = textEncoder.encode(JSON.stringify(obj));
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, vmk, plaintext);
  const combined = new Uint8Array(iv.length + cipher.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(cipher), iv.length);
  return toBase64Url(combined);
}

export async function decryptJson<T>(encB64: string, vmk: CryptoKey): Promise<T> {
  const combined = fromBase64Url(encB64);
  if (combined.length < 28) {
    throw new Error('Verschlüsselte Metadaten sind beschädigt.');
  }
  const iv = combined.subarray(0, 12);
  const cipher = combined.subarray(12);
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, vmk, cipher);
  return JSON.parse(textDecoder.decode(plaintext)) as T;
}

export async function encryptBlob(data: ArrayBuffer, vmk: CryptoKey): Promise<ArrayBuffer> {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, vmk, data);
  const out = new Uint8Array(iv.length + cipher.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(cipher), iv.length);
  return out.buffer;
}

export async function decryptBlob(encryptedData: ArrayBuffer, vmk: CryptoKey): Promise<ArrayBuffer> {
  const combined = new Uint8Array(encryptedData);
  if (combined.byteLength < 28) {
    throw new Error('Verschlüsselte Datei ist beschädigt oder zu kurz.');
  }
  const iv = combined.subarray(0, 12);
  const cipher = combined.subarray(12);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, vmk, cipher);
}
