// 暗号化モジュール (crypto.mjs) の単体確認。実データには触れない。
// 実行: node tools/lockout/selftest.mjs

import assert from 'node:assert/strict';
import {
  generateKey,
  keyToBase64,
  keyFromBase64,
  isEncryptedValue,
  isLockoutEncryptedValue,
  encryptValue,
  decryptValue,
} from './crypto.mjs';

const key = generateKey();

// 鍵の base64 往復 (GAS escrow 経由を想定)
assert.equal(keyFromBase64(keyToBase64(key)).equals(key), true);
assert.throws(() => keyFromBase64(Buffer.alloc(16).toString('base64')));

// 文字列の往復 (日本語・長文・空に近い文字列)
for (const plain of ['山田太郎', 'test@example.com', 'あ'.repeat(5000), 'enc:v1: を含む平文']) {
  const enc = encryptValue(key, plain);
  assert.equal(isEncryptedValue(enc), true);
  assert.equal(enc.startsWith('enc:lk1:'), true);
  assert.equal(decryptValue(key, enc), plain);
}

// 文字列以外の型の往復 (数値・配列・オブジェクト・真偽値)
for (const plain of [36.5, 0, ['a', 'b'], { senderName: '先生', text: '引用' }, true]) {
  const enc = encryptValue(key, plain);
  assert.equal(enc.startsWith('enc:lk1j:'), true);
  assert.deepEqual(decryptValue(key, enc), plain);
}

// 冪等性: 暗号化済みは再暗号化しない / 平文は復号で素通り / null はそのまま
const once = encryptValue(key, '秘密');
assert.equal(encryptValue(key, once), once);
assert.equal(decryptValue(key, '平文のまま'), '平文のまま');
assert.equal(encryptValue(key, null), null);
assert.equal(decryptValue(key, null), null);

// IV が毎回違うため、同じ平文でも暗号文は一致しない
assert.notEqual(encryptValue(key, '同じ文'), encryptValue(key, '同じ文'));

// 違う鍵では復号できない (GCM 認証タグ検証)
assert.throws(() => decryptValue(generateKey(), once));

// 改ざん検出
const tampered = once.slice(0, -4) + 'AAAA';
assert.throws(() => decryptValue(key, tampered));

// AAD 付き lk1: 正しい AAD でのみ復号でき、移植 (別パス/別フィールド) は失敗する
const aad = 'inc_test|users/abc|name';
const encLk = encryptValue(key, '山田太郎', aad);
assert.equal(encLk.startsWith('enc:lk1:'), true);
assert.equal(isEncryptedValue(encLk), true);
assert.equal(isLockoutEncryptedValue(encLk), true);
assert.equal(decryptValue(key, encLk, aad), '山田太郎');
assert.throws(() => decryptValue(key, encLk, 'inc_test|users/xyz|name'));
assert.throws(() => decryptValue(key, encLk)); // AAD なしでは復号できない
const encLkj = encryptValue(key, { a: 1 }, aad);
assert.equal(encLkj.startsWith('enc:lk1j:'), true);
assert.deepEqual(decryptValue(key, encLkj, aad), { a: 1 });

// 旧形式互換: enc:v1: (AADなし) と enc:v2: (案件AAD) を手組みして復号確認。
// あわせてテナント鍵暗号文 (enc:v2:・別鍵・別AAD) は案件暗号文と断定せず、
// 案件暗号化で外側から包んで復元で元の暗号文に戻せることを確認する。
import { createCipheriv, randomBytes } from 'node:crypto';
function legacyEnc(k, plain, prefix, aadText) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', k, iv);
  if (aadText) cipher.setAAD(Buffer.from(aadText, 'utf8'));
  const ct = Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()]);
  return prefix + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}
const encV1 = legacyEnc(key, '旧形式', 'enc:v1:', null);
assert.equal(isLockoutEncryptedValue(encV1), true);
assert.equal(decryptValue(key, encV1, aad), '旧形式');
const encV2Legacy = legacyEnc(key, '旧案件', 'enc:v2:', aad);
assert.equal(isLockoutEncryptedValue(encV2Legacy), false); // 接頭辞だけでは断定しない
assert.equal(decryptValue(key, encV2Legacy, aad), '旧案件');
const tenantKey = generateKey();
const tenantEnc = legacyEnc(tenantKey, 'テナント鍵の暗号文', 'enc:v2:', 'users/abc\nname');
assert.equal(isEncryptedValue(tenantEnc), true);
assert.equal(isLockoutEncryptedValue(tenantEnc), false);
assert.throws(() => decryptValue(key, tenantEnc, aad)); // 案件鍵では解けない
const wrapped = encryptValue(key, tenantEnc, aad); // 外側から包む
assert.equal(wrapped.startsWith('enc:lk1:'), true);
assert.equal(decryptValue(key, wrapped, aad), tenantEnc); // 包みを解くと元に戻る

console.log('selftest: all assertions passed');
