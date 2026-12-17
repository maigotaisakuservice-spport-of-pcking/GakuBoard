// 暗号化モジュール (crypto.mjs) の単体確認。実データには触れない。
// 実行: node tools/lockout/selftest.mjs

import assert from 'node:assert/strict';
import {
  generateKey,
  keyToBase64,
  keyFromBase64,
  isEncryptedValue,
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
  assert.equal(enc.startsWith('enc:v1:'), true);
  assert.equal(decryptValue(key, enc), plain);
}

// 文字列以外の型の往復 (数値・配列・オブジェクト・真偽値)
for (const plain of [36.5, 0, ['a', 'b'], { senderName: '先生', text: '引用' }, true]) {
  const enc = encryptValue(key, plain);
  assert.equal(enc.startsWith('enc:v1j:'), true);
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

// AAD 付き v2: 正しい AAD でのみ復号でき、移植 (別パス/別フィールド) は失敗する
const aad = 'inc_test|users/abc|name';
const encV2 = encryptValue(key, '山田太郎', aad);
assert.equal(encV2.startsWith('enc:v2:'), true);
assert.equal(isEncryptedValue(encV2), true);
assert.equal(decryptValue(key, encV2, aad), '山田太郎');
assert.throws(() => decryptValue(key, encV2, 'inc_test|users/xyz|name'));
assert.throws(() => decryptValue(key, encV2)); // AAD なしでは復号できない
const encV2j = encryptValue(key, { a: 1 }, aad);
assert.equal(encV2j.startsWith('enc:v2j:'), true);
assert.deepEqual(decryptValue(key, encV2j, aad), { a: 1 });
// v1 (旧形式) は AAD 引数が渡されても互換復号できる
const encV1 = encryptValue(key, '旧形式');
assert.equal(encV1.startsWith('enc:v1:'), true);
assert.equal(decryptValue(key, encV1, aad), '旧形式');

console.log('selftest: all assertions passed');
