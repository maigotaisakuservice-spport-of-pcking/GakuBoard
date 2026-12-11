// GakuBoard 緊急ロックアウト: フィールド暗号化モジュール
//
// AES-256-GCM で Firestore の個人情報フィールドを1値ずつ暗号化する。
// 形式:
//   文字列値      -> 'enc:v1:'  + base64(iv[12] || authTag[16] || ciphertext)
//   文字列以外の値 -> 'enc:v1j:' + base64(iv[12] || authTag[16] || ciphertext)
//                     (平文は JSON.stringify したもの。復号時に JSON.parse して
//                      数値・配列・オブジェクト等の元の型に戻す)
// どちらも接頭辞 'enc:v1' で始まるため、二重暗号化の判定は
// isEncryptedValue() の1か所で済む。
//
// 鍵は32バイト。生成した鍵は GAS の Script Properties へ預け (escrow)、
// このワークフローの実行が終わればメモリからも消える。鍵をログに出さないこと。

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const ENC_PREFIX = 'enc:v1:';
export const ENC_JSON_PREFIX = 'enc:v1j:';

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

export function isEncryptedValue(value) {
  if (typeof value !== 'string') return false;
  const prefix = value.startsWith(ENC_JSON_PREFIX)
    ? ENC_JSON_PREFIX
    : value.startsWith(ENC_PREFIX)
      ? ENC_PREFIX
      : null;
  if (!prefix) return false;
  // 接頭辞だけでは判定しない: 本体が iv+tag 以上の長さの base64 であることまで見る
  // (平文が偶然 'enc:v1:' で始まっても暗号化済みと誤認しないため)。
  const body = value.slice(prefix.length);
  return /^[A-Za-z0-9+/]+={0,2}$/.test(body) && Buffer.from(body, 'base64').length >= IV_BYTES + TAG_BYTES;
}

function encryptBuffer(key, plaintextBuffer) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintextBuffer), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

function decryptBuffer(key, base64) {
  const packed = Buffer.from(base64, 'base64');
  if (packed.length < IV_BYTES + TAG_BYTES) {
    throw new Error('encrypted value too short');
  }
  const iv = packed.subarray(0, IV_BYTES);
  const tag = packed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = packed.subarray(IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * 1つのフィールド値を暗号化する。
 * - null / undefined はそのまま返す (呼び出し側でスキップ判定してもよい)。
 * - 既に暗号化済みの文字列はそのまま返す (冪等性: 再実行で二重暗号化しない)。
 * - 文字列は enc:v1:、それ以外 (数値・真偽値・配列・オブジェクト) は
 *   JSON 化して enc:v1j: にする。
 */
export function encryptValue(key, value) {
  if (value === null || value === undefined) return value;
  if (isEncryptedValue(value)) return value;
  if (typeof value === 'string') {
    return ENC_PREFIX + encryptBuffer(key, Buffer.from(value, 'utf8'));
  }
  return ENC_JSON_PREFIX + encryptBuffer(key, Buffer.from(JSON.stringify(value), 'utf8'));
}

/**
 * encryptValue の逆。暗号化されていない値はそのまま返す (冪等性)。
 * 鍵が違う・改ざんされている場合は GCM の認証タグ検証で例外になる。
 */
export function decryptValue(key, value) {
  if (!isEncryptedValue(value)) return value;
  if (value.startsWith(ENC_JSON_PREFIX)) {
    const plain = decryptBuffer(key, value.slice(ENC_JSON_PREFIX.length)).toString('utf8');
    return JSON.parse(plain);
  }
  return decryptBuffer(key, value.slice(ENC_PREFIX.length)).toString('utf8');
}
