// GakuBoard 緊急ロックアウト: フィールド暗号化モジュール
//
// AES-256-GCM で Firestore の個人情報フィールドを1値ずつ暗号化する。
// 形式 (新規暗号化は案件専用接頭辞):
//   文字列値      -> 'enc:lk1:'  + base64(iv[12] || authTag[16] || ciphertext)
//   文字列以外の値 -> 'enc:lk1j:' + base64(iv[12] || authTag[16] || ciphertext)
//                     (平文は JSON.stringify したもの。復号時に JSON.parse して
//                      数値・配列・オブジェクト等の元の型に戻す)
//   AAD (案件ID・文書パス・フィールド名) を束縛し、暗号文を別文書・
//   別フィールドへ移植しても復号できないようにする。
// 旧形式 enc:v1:/v1j: (AADなし) と enc:v2:/v2j: (AAD付き) は復号互換を維持する。
// ただし enc:v2: はテナント鍵暗号化 (js/field-crypto.js) と同じ接頭辞のため、
// 「案件暗号文かどうか」は接頭辞だけでは判定できない。判定は
// isLockoutEncryptedValue() (lk1/v1 系のみ確実) と、v2 については
// 案件AADで復号できるかで行う (lockout.mjs の transformDoc 参照)。
// テナント鍵暗号文は案件暗号化で外側から包み (lk1化)、復元で包みを解いて
// 元のテナント鍵暗号文に戻す。
//
// 鍵は32バイト。生成した鍵は GAS の Script Properties へ預け (escrow)、
// このワークフローの実行が終わればメモリからも消える。鍵をログに出さないこと。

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
// 接頭辞だけで「案件暗号文」と断定できるもの (テナント鍵暗号化は使わない)。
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
  // 接頭辞だけでは判定しない: 本体が iv+tag 以上の長さの base64 であることまで見る
  // (平文が偶然接頭辞で始まっても暗号化済みと誤認しないため)。
  const body = value.slice(prefix.length);
  return /^[A-Za-z0-9+/]+={0,2}$/.test(body) && Buffer.from(body, 'base64').length >= IV_BYTES + TAG_BYTES;
}

export function isEncryptedValue(value) {
  return hasEncryptedShape(value, ALL_PREFIXES);
}

/**
 * 接頭辞だけで案件暗号文と断定できるか (enc:lk1:/lk1j: と旧 enc:v1:/v1j:)。
 * enc:v2:/v2j: はテナント鍵暗号文の可能性があるため false。
 * v2 が案件暗号文かどうかは案件AADでの復号可否で判定すること。
 */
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

/**
 * 1つのフィールド値を暗号化する。
 * - null / undefined はそのまま返す (呼び出し側でスキップ判定してもよい)。
 * - 既に案件暗号化済みの文字列はそのまま返す (冪等性: 再実行で二重暗号化しない)。
 *   テナント鍵暗号文 (enc:v2:) は案件暗号文ではないため、外側から包む。
 * - 文字列は enc:lk1:、それ以外 (数値・真偽値・配列・オブジェクト) は
 *   JSON 化して enc:lk1j: にする。
 */
export function encryptValue(key, value, aad) {
  if (value === null || value === undefined) return value;
  if (isLockoutEncryptedValue(value)) return value;
  if (typeof value === 'string') {
    return ENC_LK_PREFIX + encryptBuffer(key, Buffer.from(value, 'utf8'), aad);
  }
  return ENC_LK_JSON_PREFIX + encryptBuffer(key, Buffer.from(JSON.stringify(value), 'utf8'), aad);
}

/**
 * encryptValue の逆。暗号化されていない値はそのまま返す (冪等性)。
 * 鍵が違う・改ざんされている場合は GCM の認証タグ検証で例外になる。
 */
export function decryptValue(key, value, aad) {
  if (!isEncryptedValue(value)) return value;
  // lk1 / v2 は AAD 必須 (渡されなければ認証タグ検証で例外になる)。
  // v1 は AAD なしの旧形式としてそのまま復号する (互換維持)。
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
