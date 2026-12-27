import { describe, expect, it } from 'vitest';
import {
  decryptBlob,
  decryptJson,
  deriveAuthAndKek,
  deriveRecoveryCredentials,
  encryptBlob,
  encryptJson,
  generateRecoveryKey,
  generateVaultMasterKey,
  hashUsername,
  randomSalt,
  unwrapVaultKey,
  wrapVaultKey,
} from '../src/crypto/e2ee';

describe('E2EE Zero-Knowledge Crypto', () => {
  it('hashes usernames deterministically and case-insensitively', async () => {
    const a = await hashUsername('Doctor.House');
    const b = await hashUsername('  doctor.house  ');
    expect(a).toHaveLength(64);
    expect(a).toBe(b);
  });

  it('wraps and unwraps VMK with password-derived KEK and recovery key', async () => {
    const authSalt = randomSalt(16);
    const vaultSalt = randomSalt(16);
    const { authKeyHash, kek } = await deriveAuthAndKek('SuperSicher!2026', authSalt, vaultSalt);
    expect(authKeyHash.length).toBeGreaterThan(32);

    const vmk = await generateVaultMasterKey();
    const wrapped = await wrapVaultKey(vmk, kek);
    const unwrapped = await unwrapVaultKey(wrapped, kek);

    const recoveryKey = generateRecoveryKey();
    expect(recoveryKey.split('-')).toHaveLength(5);
    const { recoveryKek } = await deriveRecoveryCredentials(recoveryKey);
    const wrappedRec = await wrapVaultKey(vmk, recoveryKek);
    const unwrappedFromRec = await unwrapVaultKey(wrappedRec, recoveryKek);

    const payload = { name: 'Kopf MRT', folder: 'Archiv/2026' };
    const enc = await encryptJson(payload, unwrapped);
    const dec = await decryptJson<typeof payload>(enc, unwrappedFromRec);
    expect(dec).toEqual(payload);
  });

  it('encrypts/decrypts binary blobs and detects tampering', async () => {
    const vmk = await generateVaultMasterKey();
    const raw = new Uint8Array([0, 1, 2, 3, 42, 99, 255, 128, 64]).buffer;
    const enc = await encryptBlob(raw, vmk);
    expect(enc.byteLength).toBe(raw.byteLength + 12 + 16);

    const dec = await decryptBlob(enc, vmk);
    expect(new Uint8Array(dec)).toEqual(new Uint8Array(raw));

    // Flip one ciphertext byte -> must throw authentication error
    const tampered = new Uint8Array(enc.slice(0));
    tampered[tampered.length - 1] ^= 0xff;
    await expect(decryptBlob(tampered.buffer, vmk)).rejects.toThrow();
  });
});
