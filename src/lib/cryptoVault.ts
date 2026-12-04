import type { EncryptedPayload, VaultRecoveryBundle } from '../types/note';

const PBKDF2_ITERATIONS = 210_000;
const VERIFIER_PLAINTEXT = 'DROPKEEP_VAULT_OK_V1';
const BINARY_MAGIC = [0x44, 0x4b, 0x45, 0x31] as const; // 'DKE1'
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function getCrypto(): Crypto {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.subtle) {
    return globalThis.crypto;
  }
  throw new Error('WebCrypto subtle API is unavailable in this environment.');
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    const out = new Uint8Array(new ArrayBuffer(buf.length));
    out.set(buf);
    return out;
  }
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function isVaultSupported(): boolean {
  return typeof globalThis !== 'undefined' && Boolean(globalThis.crypto?.subtle);
}

export function generateSaltBase64(): string {
  const salt = new Uint8Array(new ArrayBuffer(16));
  getCrypto().getRandomValues(salt);
  return bytesToBase64(salt);
}

export async function deriveVaultKeyFromSaltBytes(
  passphrase: string,
  saltBytes: Uint8Array<ArrayBuffer>
): Promise<CryptoKey> {
  const cryptoApi = getCrypto();
  const enc = new TextEncoder();
  const baseKey = await cryptoApi.subtle.importKey(
    'raw',
    enc.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return cryptoApi.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function deriveVaultKey(passphrase: string, saltBase64: string): Promise<CryptoKey> {
  return deriveVaultKeyFromSaltBytes(passphrase, base64ToBytes(saltBase64));
}

export async function encryptVaultText(
  plaintext: string,
  passphrase: string,
  saltBase64?: string
): Promise<EncryptedPayload> {
  const cryptoApi = getCrypto();
  const salt = saltBase64 || generateSaltBase64();
  const key = await deriveVaultKey(passphrase, salt);
  const iv = new Uint8Array(new ArrayBuffer(12));
  cryptoApi.getRandomValues(iv);

  const enc = new TextEncoder().encode(plaintext);
  const cipherBuf = await cryptoApi.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    enc
  );

  return {
    version: 1,
    iv: bytesToBase64(iv),
    salt,
    ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
  };
}

export async function decryptVaultText(
  payload: EncryptedPayload,
  passphrase: string
): Promise<string> {
  const cryptoApi = getCrypto();
  const key = await deriveVaultKey(passphrase, payload.salt);
  const plainBuf = await cryptoApi.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(payload.iv) },
    key,
    base64ToBytes(payload.ciphertext)
  );
  return new TextDecoder().decode(plainBuf);
}

export function isEncryptedVaultBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 32 &&
    bytes[0] === BINARY_MAGIC[0] &&
    bytes[1] === BINARY_MAGIC[1] &&
    bytes[2] === BINARY_MAGIC[2] &&
    bytes[3] === BINARY_MAGIC[3]
  );
}

export async function encryptVaultBytes(
  plainBytes: Uint8Array,
  passphrase: string,
  saltBase64?: string
): Promise<Uint8Array<ArrayBuffer>> {
  if (isEncryptedVaultBytes(plainBytes)) {
    const copy = new Uint8Array(new ArrayBuffer(plainBytes.byteLength));
    copy.set(plainBytes);
    return copy;
  }
  const cryptoApi = getCrypto();
  const saltBytes = saltBase64
    ? base64ToBytes(saltBase64)
    : (() => {
        const s = new Uint8Array(new ArrayBuffer(16));
        cryptoApi.getRandomValues(s);
        return s;
      })();
  const key = await deriveVaultKeyFromSaltBytes(passphrase, saltBytes);
  const iv = new Uint8Array(new ArrayBuffer(12));
  cryptoApi.getRandomValues(iv);

  const inputCopy = new Uint8Array(new ArrayBuffer(plainBytes.byteLength));
  inputCopy.set(plainBytes);

  const cipherBuf = await cryptoApi.subtle.encrypt({ name: 'AES-GCM', iv }, key, inputCopy);
  const cipherBytes = new Uint8Array(cipherBuf);

  // Header: 4-byte 'DKE1' + 16-byte salt + 12-byte IV + ciphertext
  const out = new Uint8Array(new ArrayBuffer(4 + 16 + 12 + cipherBytes.byteLength));
  out.set(BINARY_MAGIC, 0);
  out.set(saltBytes.subarray(0, 16), 4);
  out.set(iv, 20);
  out.set(cipherBytes, 32);
  return out;
}

export async function decryptVaultBytes(
  encryptedBytes: Uint8Array,
  passphrase: string
): Promise<Uint8Array<ArrayBuffer>> {
  if (!isEncryptedVaultBytes(encryptedBytes)) {
    throw new Error('Not a valid encrypted DropKeep Vault binary envelope.');
  }
  const cryptoApi = getCrypto();
  const saltBytes = new Uint8Array(new ArrayBuffer(16));
  saltBytes.set(encryptedBytes.subarray(4, 20));
  const iv = new Uint8Array(new ArrayBuffer(12));
  iv.set(encryptedBytes.subarray(20, 32));
  const ciphertext = new Uint8Array(new ArrayBuffer(encryptedBytes.byteLength - 32));
  ciphertext.set(encryptedBytes.subarray(32));

  const key = await deriveVaultKeyFromSaltBytes(passphrase, saltBytes);
  const plainBuf = await cryptoApi.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  return new Uint8Array(plainBuf);
}

export async function encryptVaultBlob(
  blob: Blob,
  passphrase: string,
  saltBase64?: string
): Promise<Blob> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const encrypted = await encryptVaultBytes(buf, passphrase, saltBase64);
  return new Blob([encrypted], { type: 'application/octet-stream' });
}

export async function decryptVaultBlob(
  blob: Blob,
  passphrase: string,
  originalMimeType = 'application/octet-stream'
): Promise<Blob> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  if (!isEncryptedVaultBytes(buf)) {
    return blob;
  }
  const plain = await decryptVaultBytes(buf, passphrase);
  return new Blob([plain], { type: originalMimeType });
}

export async function createVaultVerifier(passphrase: string): Promise<{
  vaultSalt: string;
  vaultVerifier: EncryptedPayload;
}> {
  const vaultSalt = generateSaltBase64();
  const vaultVerifier = await encryptVaultText(VERIFIER_PLAINTEXT, passphrase, vaultSalt);
  return { vaultSalt, vaultVerifier };
}

export async function verifyVaultPassphrase(
  passphrase: string,
  verifier: EncryptedPayload
): Promise<boolean> {
  try {
    const decrypted = await decryptVaultText(verifier, passphrase);
    return decrypted === VERIFIER_PLAINTEXT;
  } catch {
    return false;
  }
}

export function generateVaultRecoveryKey(): string {
  const cryptoApi = getCrypto();
  const random = new Uint8Array(24);
  cryptoApi.getRandomValues(random);
  const groups: string[] = [];
  for (let g = 0; g < 6; g++) {
    let chunk = '';
    for (let i = 0; i < 4; i++) {
      chunk += RECOVERY_ALPHABET[random[g * 4 + i] % RECOVERY_ALPHABET.length];
    }
    groups.push(chunk);
  }
  return `DKRK-${groups.join('-')}`;
}

export async function createVaultRecoveryBundle(
  passphrase: string,
  vaultSalt: string,
  recoveryKey: string
): Promise<VaultRecoveryBundle> {
  const normalizedKey = recoveryKey.trim().toUpperCase();
  const wrappedPassphrase = await encryptVaultText(passphrase, normalizedKey);
  return {
    app: 'DropKeep',
    version: 1,
    createdAt: new Date().toISOString(),
    recoveryKeyHint: `${normalizedKey.slice(0, 9)}••••${normalizedKey.slice(-4)}`,
    vaultSalt,
    wrappedPassphrase,
  };
}

export async function recoverPassphraseFromBundle(
  bundle: VaultRecoveryBundle,
  recoveryKey: string
): Promise<string> {
  const normalizedKey = recoveryKey.trim().toUpperCase();
  return decryptVaultText(bundle.wrappedPassphrase, normalizedKey);
}
