import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const ENC_PREFIX = 'enc:v1:';
export const ENC_JSON_PREFIX = 'enc:v1j:';
export const ENC_V2_PREFIX = 'enc:v2:';
export const ENC_V2_JSON_PREFIX = 'enc:v2j:';
export const ENC_LK_PREFIX = 'enc:lk1:';
export const ENC_LK_JSON_PREFIX = 'enc:lk1j:';
const ALL_PREFIXES = [
  ENC_LK_JSON_PREFIX, ENC_LK_PREFIX,
  ENC_V2_JSON_PREFIX, ENC_V2_PREFIX, ENC_JSON_PREFIX, ENC_PREFIX,
];
const LOCKOUT_ONLY_PREFIXES = [
  ENC_LK_JSON_PREFIX, ENC_LK_PREFIX, ENC_JSON_PREFIX, ENC_PREFIX,
];

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function generateKey() {
  return randomBytes(KEY_BYTES);
}

export function keyToBase64(key) {
  return key.toString('base64');
}

export function keyFromBase64(base64) {
  const key = Buffer.from(String(base64 ?? ''), 'base64');
  if (key.length !== KEY_BYTES) {
    throw new Error(`invalid escrow key length: ${key.length}`);
  }
  return key;
}

function hasEncryptedShape(value, prefixes) {
  if (typeof value !== 'string') return false;
  const prefix = prefixes.find((p) => value.startsWith(p)) ?? null;
  if (!prefix) return false;
  const body = value.slice(prefix.length);
  return /^[A-Za-z0-9+/]+={0,2}$/.test(body) && Buffer.from(body, 'base64').length >= IV_BYTES + TAG_BYTES;
}

export function isEncryptedValue(value) {
  return hasEncryptedShape(value, ALL_PREFIXES);
}

export function isLockoutEncryptedValue(value) {
  return hasEncryptedShape(value, LOCKOUT_ONLY_PREFIXES);
}

function encryptBuffer(key, plaintextBuffer, aad) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  if (aad) cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintextBuffer), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

function decryptBuffer(key, base64, aad) {
  const packed = Buffer.from(base64, 'base64');
  if (packed.length < IV_BYTES + TAG_BYTES) {
    throw new Error('encrypted value too short');
  }
  const iv = packed.subarray(0, IV_BYTES);
  const tag = packed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = packed.subarray(IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  if (aad) decipher.setAAD(Buffer.from(String(aad), 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function encryptValue(key, value, aad) {
  if (value === null || value === undefined) return value;
  if (isLockoutEncryptedValue(value)) return value;
  if (typeof value === 'string') {
    return ENC_LK_PREFIX + encryptBuffer(key, Buffer.from(value, 'utf8'), aad);
  }
  return ENC_LK_JSON_PREFIX + encryptBuffer(key, Buffer.from(JSON.stringify(value), 'utf8'), aad);
}

export function decryptValue(key, value, aad) {
  if (!isEncryptedValue(value)) return value;
  if (value.startsWith(ENC_LK_JSON_PREFIX)) {
    const plain = decryptBuffer(key, value.slice(ENC_LK_JSON_PREFIX.length), aad).toString('utf8');
    return JSON.parse(plain);
  }
  if (value.startsWith(ENC_LK_PREFIX)) {
    return decryptBuffer(key, value.slice(ENC_LK_PREFIX.length), aad).toString('utf8');
  }
  if (value.startsWith(ENC_V2_JSON_PREFIX)) {
    const plain = decryptBuffer(key, value.slice(ENC_V2_JSON_PREFIX.length), aad).toString('utf8');
    return JSON.parse(plain);
  }
  if (value.startsWith(ENC_V2_PREFIX)) {
    return decryptBuffer(key, value.slice(ENC_V2_PREFIX.length), aad).toString('utf8');
  }
  if (value.startsWith(ENC_JSON_PREFIX)) {
    const plain = decryptBuffer(key, value.slice(ENC_JSON_PREFIX.length)).toString('utf8');
    return JSON.parse(plain);
  }
  return decryptBuffer(key, value.slice(ENC_PREFIX.length)).toString('utf8');
}
