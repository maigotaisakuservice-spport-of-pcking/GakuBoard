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

assert.equal(keyFromBase64(keyToBase64(key)).equals(key), true);
assert.throws(() => keyFromBase64(Buffer.alloc(16).toString('base64')));

for (const plain of ['山田太郎', 'test@example.com', 'あ'.repeat(5000), 'enc:v1: を含む平文']) {
  const enc = encryptValue(key, plain);
  assert.equal(isEncryptedValue(enc), true);
  assert.equal(enc.startsWith('enc:lk1:'), true);
  assert.equal(decryptValue(key, enc), plain);
}

for (const plain of [36.5, 0, ['a', 'b'], { senderName: '先生', text: '引用' }, true]) {
  const enc = encryptValue(key, plain);
  assert.equal(enc.startsWith('enc:lk1j:'), true);
  assert.deepEqual(decryptValue(key, enc), plain);
}

const once = encryptValue(key, '秘密');
assert.equal(encryptValue(key, once), once);
assert.equal(decryptValue(key, '平文のまま'), '平文のまま');
assert.equal(encryptValue(key, null), null);
assert.equal(decryptValue(key, null), null);

assert.notEqual(encryptValue(key, '同じ文'), encryptValue(key, '同じ文'));

assert.throws(() => decryptValue(generateKey(), once));

const tampered = once.slice(0, -4) + 'AAAA';
assert.throws(() => decryptValue(key, tampered));

const aad = 'inc_test|users/abc|name';
const encLk = encryptValue(key, '山田太郎', aad);
assert.equal(encLk.startsWith('enc:lk1:'), true);
assert.equal(isEncryptedValue(encLk), true);
assert.equal(isLockoutEncryptedValue(encLk), true);
assert.equal(decryptValue(key, encLk, aad), '山田太郎');
assert.throws(() => decryptValue(key, encLk, 'inc_test|users/xyz|name'));
assert.throws(() => decryptValue(key, encLk));
const encLkj = encryptValue(key, { a: 1 }, aad);
assert.equal(encLkj.startsWith('enc:lk1j:'), true);
assert.deepEqual(decryptValue(key, encLkj, aad), { a: 1 });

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
assert.equal(isLockoutEncryptedValue(encV2Legacy), false);
assert.equal(decryptValue(key, encV2Legacy, aad), '旧案件');
const tenantKey = generateKey();
const tenantEnc = legacyEnc(tenantKey, 'テナント鍵の暗号文', 'enc:v2:', 'users/abc\nname');
assert.equal(isEncryptedValue(tenantEnc), true);
assert.equal(isLockoutEncryptedValue(tenantEnc), false);
assert.throws(() => decryptValue(key, tenantEnc, aad));
const wrapped = encryptValue(key, tenantEnc, aad);
assert.equal(wrapped.startsWith('enc:lk1:'), true);
assert.equal(decryptValue(key, wrapped, aad), tenantEnc);

console.log('selftest: all assertions passed');
