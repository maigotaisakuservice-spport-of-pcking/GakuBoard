// js/field-crypto.js — 個人情報フィールド暗号化 (2026-12-18)
//
// テナント毎 AES-256-GCM 鍵で個人情報フィールドを暗号化して Firestore に保存する。
// 形式は緊急ロックアウト (tools/lockout/crypto.mjs) と互換:
//   文字列      -> 'enc:v2:'  + base64(iv[12] || tag[16] || ciphertext)
//   文字列以外  -> 'enc:v2j:' + base64(...)  (平文は JSON)
//   AAD = 文書パス + '\n' + フィールド名 (移植復号を防ぐ)
// 平文のままの既存データはそのまま読める (両対応)。書き込み時に暗号化される。
//
// 鍵は GAS (tenant-key) が保管し、ログイン後に ID トークン検証のうえ
// 所属テナントの鍵だけを受け取る。鍵は sessionStorage にキャッシュし
// (タブを閉じれば消える)、ログアウト時に消去する。
// 鍵が未作成のテナント (super_admin が未発行) では平文のまま動作する
// (移行期間。発行後は書き込みから順次暗号化される)。
//
// Firestore ファサード (js/firebase-init.js) が読み書き時に自動で
// 暗号化/復号するため、各画面のコードは平文のまま扱える。
// そのため暗号化/復号は同期処理である必要があり、AES-GCM を
// 純 JS で実装している (WebCrypto は非同期のため使えない)。
// 実装は Node crypto との相互運用テストで検証済み。
//
// デモ画面は Firebase にアクセスしないため対象外 (このファイルも読み込まない)。

(function () {
    'use strict';

    var GAS_URL = 'https://script.google.com/macros/s/AKfycbyWN9GRb74jFfxdSt14eEJJ1EF5a_sgLwBZRyVWFgaa3toyzBl6wcNzg_CcaIUSec8o/exec'; // デプロイ後に tenant-key GAS の URL を設定する
    var STORAGE_KEY = '_gb_tk_v1';

    // ---------------------------------------------------------------
    // 暗号化対象フィールド (コレクション名 -> フィールド名リスト)
    // サブコレクションは末尾のコレクション名で判定する。
    // ---------------------------------------------------------------
    var ENCRYPTED_FIELDS = {
        users: ['name', 'kana', 'email', 'attendanceNumber'],
        publicProfiles: ['name'],
        daily_records: ['studentName', 'mood', 'temperature', 'comment', 'handlingNote'],
        attendance: ['studentName', 'reason'],
        messages: ['text', 'senderName', 'replyTo', 'mentionNames'],
        submissions: ['studentName', 'comment', 'feedback'],
        scores: ['studentName', 'comment'],
        quizAnswers: ['studentName', 'answers', 'comment'],
        supportTickets: ['subject', 'body', 'email'],
        channels: ['memberNames'],
        dmIndex: ['partnerName'],
        channelIndex: ['partnerName']
    };

    function fieldsForPath(path) {
        if (!path) return null;
        var parts = String(path).split('/');
        // 文書パス (偶数要素) のコレクション名は末尾-1
        var coll = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
        return ENCRYPTED_FIELDS[coll] || null;
    }

    // ---------------------------------------------------------------
    // AES-256 (暗号化のみ。GCM は CTR モードなので復号も同じ)
    // ---------------------------------------------------------------
    var SBOX = (function () {
        // GF(2^8) 逆元 + アフィン変換で S-box を生成
        var p = 1, q = 1, sbox = new Uint8Array(256);
        do {
            p = p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? 0x1b : 0);
            q ^= q << 1; q ^= q << 2; q ^= q << 4;
            q &= 0xff;
            if (q & 0x80) q ^= 0x09;
            q &= 0xff;
            var x = q;
            var s = x;
            for (var i = 0; i < 4; i++) {
                x = ((x << 1) | (x >> 7)) & 0xff;
                s ^= x;
            }
            sbox[p] = (s ^ 0x63) & 0xff;
        } while (p !== 1);
        sbox[0] = 0x63;
        return sbox;
    })();

    function expandKey(key) { // key: Uint8Array(32) -> 60 words
        var w = new Uint8Array(240);
        w.set(key);
        var rcon = 1;
        for (var i = 8; i < 60; i++) {
            var t0 = w[(i - 1) * 4], t1 = w[(i - 1) * 4 + 1], t2 = w[(i - 1) * 4 + 2], t3 = w[(i - 1) * 4 + 3];
            if (i % 8 === 0) {
                var tmp = t0;
                t0 = SBOX[t1] ^ rcon; t1 = SBOX[t2]; t2 = SBOX[t3]; t3 = SBOX[tmp];
                rcon = ((rcon << 1) ^ (rcon & 0x80 ? 0x1b : 0)) & 0xff;
            } else if (i % 8 === 4) {
                t0 = SBOX[t0]; t1 = SBOX[t1]; t2 = SBOX[t2]; t3 = SBOX[t3];
            }
            w[i * 4] = w[(i - 8) * 4] ^ t0;
            w[i * 4 + 1] = w[(i - 8) * 4 + 1] ^ t1;
            w[i * 4 + 2] = w[(i - 8) * 4 + 2] ^ t2;
            w[i * 4 + 3] = w[(i - 8) * 4 + 3] ^ t3;
        }
        return w;
    }

    function xtime(a) { return ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff; }

    function aesBlock(w, input) { // input/output Uint8Array(16), column-major
        var s = new Uint8Array(16);
        for (var i = 0; i < 16; i++) s[i] = input[i] ^ w[i];
        for (var round = 1; round <= 14; round++) {
            // SubBytes + ShiftRows
            var t = new Uint8Array(16);
            for (var r = 0; r < 4; r++) {
                for (var c = 0; c < 4; c++) {
                    t[c * 4 + r] = SBOX[s[((c + r) % 4) * 4 + r]];
                }
            }
            s = t;
            if (round < 14) {
                // MixColumns
                for (var c2 = 0; c2 < 4; c2++) {
                    var a0 = s[c2 * 4], a1 = s[c2 * 4 + 1], a2 = s[c2 * 4 + 2], a3 = s[c2 * 4 + 3];
                    s[c2 * 4] = xtime(a0) ^ (xtime(a1) ^ a1) ^ a2 ^ a3;
                    s[c2 * 4 + 1] = a0 ^ xtime(a1) ^ (xtime(a2) ^ a2) ^ a3;
                    s[c2 * 4 + 2] = a0 ^ a1 ^ xtime(a2) ^ (xtime(a3) ^ a3);
                    s[c2 * 4 + 3] = (xtime(a0) ^ a0) ^ a1 ^ a2 ^ xtime(a3);
                }
            }
            for (var j = 0; j < 16; j++) s[j] ^= w[round * 16 + j];
        }
        return s;
    }

    // GHASH (BigInt)
    function ghash(hBytes, aad, ciphertext) {
        function toBig(bytes) {
            var v = 0n;
            for (var i = 0; i < bytes.length; i++) v = (v << 8n) | BigInt(bytes[i]);
            return v << BigInt((16 - (bytes.length % 16)) % 16) * 8n;
        }
        var H = 0n;
        for (var i = 0; i < 16; i++) H = (H << 8n) | BigInt(hBytes[i]);
        var R = 0xe1000000000000000000000000000000n;
        function mul(x, y) {
            var z = 0n, v = y;
            for (var i = 0; i < 128; i++) {
                if ((x >> BigInt(127 - i)) & 1n) z ^= v;
                if (v & 1n) v = (v >> 1n) ^ R; else v >>= 1n;
            }
            return z;
        }
        var y = 0n;
        function absorb(data) {
            for (var off = 0; off < data.length; off += 16) {
                y ^= toBig(data.subarray(off, Math.min(off + 16, data.length)));
                y = mul(y, H);
            }
        }
        absorb(aad);
        absorb(ciphertext);
        var lenBlock = (BigInt(aad.length * 8) << 64n) | BigInt(ciphertext.length * 8);
        y ^= lenBlock;
        y = mul(y, H);
        var out = new Uint8Array(16);
        for (var j = 15; j >= 0; j--) { out[j] = Number(y & 0xffn); y >>= 8n; }
        return out;
    }

    function gcmCrypt(w, iv, data) { // CTR
        var counter = new Uint8Array(16);
        counter.set(iv);
        counter[15] = 1;
        var out = new Uint8Array(data.length);
        for (var off = 0; off < data.length; off += 16) {
            // inc32
            var c = ((counter[12] << 24) | (counter[13] << 16) | (counter[14] << 8) | counter[15]) >>> 0;
            c = (c + 1) >>> 0;
            counter[12] = c >>> 24; counter[13] = c >>> 16; counter[14] = c >>> 8; counter[15] = c;
            var ks = aesBlock(w, counter);
            var n = Math.min(16, data.length - off);
            for (var i = 0; i < n; i++) out[off + i] = data[off + i] ^ ks[i];
        }
        return out;
    }

    function gcmEncrypt(key, iv, plaintext, aad) {
        var w = expandKey(key);
        var h = aesBlock(w, new Uint8Array(16));
        var ct = gcmCrypt(w, iv, plaintext);
        var s = ghash(h, aad, ct);
        var j0 = new Uint8Array(16);
        j0.set(iv); j0[15] = 1;
        var ej0 = aesBlock(w, j0);
        var tag = new Uint8Array(16);
        for (var i = 0; i < 16; i++) tag[i] = s[i] ^ ej0[i];
        return { ct: ct, tag: tag };
    }

    function gcmDecrypt(key, iv, ct, tag, aad) {
        var w = expandKey(key);
        var h = aesBlock(w, new Uint8Array(16));
        var s = ghash(h, aad, ct);
        var j0 = new Uint8Array(16);
        j0.set(iv); j0[15] = 1;
        var ej0 = aesBlock(w, j0);
        var diff = 0;
        for (var i = 0; i < 16; i++) diff |= (s[i] ^ ej0[i]) ^ tag[i];
        if (diff !== 0) throw new Error('field-crypto: authentication failed');
        return gcmCrypt(w, iv, ct);
    }

    // ---------------------------------------------------------------
    // base64 / UTF-8
    // ---------------------------------------------------------------
    function b64encode(bytes) {
        var bin = '';
        for (var i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return btoa(bin);
    }
    function b64decode(str) {
        var bin = atob(str);
        var out = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }
    var encoder = new TextEncoder();
    var decoder = new TextDecoder();

    var PREFIXES = ['enc:v2j:', 'enc:v2:', 'enc:v1j:', 'enc:v1:'];
    function isEncryptedValue(value) {
        if (typeof value !== 'string') return false;
        for (var i = 0; i < PREFIXES.length; i++) {
            if (value.indexOf(PREFIXES[i]) === 0) {
                var body = value.slice(PREFIXES[i].length);
                return /^[A-Za-z0-9+/]+={0,2}$/.test(body) && body.length >= 38;
            }
        }
        return false;
    }

    // ---------------------------------------------------------------
    // 鍵管理: tenantId -> Uint8Array(32)
    // ---------------------------------------------------------------
    var keys = {};
    var currentTenantId = null;
    var noKeyTenants = {};

    function loadCache() {
        try {
            var raw = sessionStorage.getItem(STORAGE_KEY);
            if (!raw) return;
            var obj = JSON.parse(raw);
            Object.keys(obj).forEach(function (tid) {
                var k = b64decode(obj[tid]);
                if (k.length === 32) keys[tid] = k;
            });
        } catch (e) { /* ignore */ }
    }
    function saveCache() {
        try {
            var obj = {};
            Object.keys(keys).forEach(function (tid) { obj[tid] = b64encode(keys[tid]); });
            sessionStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
        } catch (e) { /* ignore */ }
    }
    loadCache();

    function setKey(tenantId, base64Key) {
        var k = b64decode(base64Key);
        if (k.length !== 32) throw new Error('field-crypto: invalid key length');
        keys[tenantId] = k;
        delete noKeyTenants[tenantId];
        saveCache();
    }

    // GAS から鍵を取得する。user は Firebase User (getIdToken 必須)。
    // tenantId 省略時は所属テナント。戻り値: true=鍵あり false=未発行/取得不可
    var lastKeyError = null;
    function ensureKey(user, tenantId) {
        if (tenantId && keys[tenantId]) { currentTenantId = tenantId; return Promise.resolve(true); }
        if (!tenantId && currentTenantId && keys[currentTenantId]) return Promise.resolve(true);
        if (!GAS_URL || !user || typeof user.getIdToken !== 'function') {
            return Promise.resolve(false);
        }
        return user.getIdToken().then(function (idToken) {
            return fetch(GAS_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                body: JSON.stringify({ action: 'getKey', idToken: idToken, tenantId: tenantId || undefined, mfaToken: (window.AdminMfa && window.AdminMfa.token()) || undefined })
            });
        }).then(function (res) { return res.json(); }).then(function (data) {
            var keyB64 = data && (data.keyBase64 || data.key);
            if (data && data.ok && keyB64 && data.tenantId) {
                setKey(data.tenantId, keyB64);
                currentTenantId = data.tenantId;
                return true;
            }
            if (data && data.ok && data.noKey) {
                if (tenantId) noKeyTenants[tenantId] = true;
                lastKeyError = 'noKey';
                return false;
            }
            lastKeyError = (data && (data.reason || data.detail)) || 'unknown';
            console.warn('FieldCrypto getKey failed:', lastKeyError);
            return false;
        }).catch(function (e) {
            lastKeyError = String(e && e.message || e);
            console.warn('FieldCrypto getKey error:', lastKeyError);
            return false;
        });
    }

    // super_admin 用: テナント鍵を新規発行する
    function createKey(user, tenantId) {
        if (!GAS_URL) return Promise.reject(new Error('tenant-key GAS URL 未設定'));
        return user.getIdToken().then(function (idToken) {
            return fetch(GAS_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                body: JSON.stringify({ action: 'createKey', idToken: idToken, tenantId: tenantId, mfaToken: (window.AdminMfa && window.AdminMfa.token()) || undefined })
            });
        }).then(function (res) { return res.json(); }).then(function (data) {
            if (data && data.ok) return ensureKey(user, tenantId).then(function () { return data; });
            return data;
        });
    }

    function clearKeys() {
        keys = {};
        currentTenantId = null;
        try { sessionStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
    }

    // ---------------------------------------------------------------
    // 値の暗号化/復号
    // ---------------------------------------------------------------
    function encryptValue(tenantId, path, field, value) {
        if (value === null || value === undefined) return value;
        if (isEncryptedValue(value)) return value;
        var key = keys[tenantId] || (currentTenantId && keys[currentTenantId]);
        if (!key) return value; // 鍵未発行テナントは平文 (移行期間)
        var isString = typeof value === 'string';
        var plain = encoder.encode(isString ? value : JSON.stringify(value));
        var iv = new Uint8Array(12);
        crypto.getRandomValues(iv);
        var aad = encoder.encode(path + '\n' + field);
        var enc = gcmEncrypt(key, iv, plain, aad);
        var packed = new Uint8Array(12 + 16 + enc.ct.length);
        packed.set(iv, 0);
        packed.set(enc.tag, 12);
        packed.set(enc.ct, 28);
        return (isString ? 'enc:v2:' : 'enc:v2j:') + b64encode(packed);
    }

    function decryptValue(tenantId, path, field, value) {
        if (!isEncryptedValue(value)) return value;
        // 鍵候補: 指定テナント → 現在テナント → 保持中の全鍵 (super_admin 横断閲覧)
        var candidates = [];
        if (tenantId && keys[tenantId]) candidates.push(keys[tenantId]);
        if (currentTenantId && keys[currentTenantId] && candidates.indexOf(keys[currentTenantId]) < 0) {
            candidates.push(keys[currentTenantId]);
        }
        Object.keys(keys).forEach(function (tid) {
            if (candidates.indexOf(keys[tid]) < 0) candidates.push(keys[tid]);
        });
        if (!candidates.length) return value; // 鍵未取得: 暗号文のまま返す
        var isJson = value.indexOf('enc:v2j:') === 0 || value.indexOf('enc:v1j:') === 0;
        var isV2 = value.indexOf('enc:v2') === 0;
        var body = value.slice(value.indexOf(':', 4) + 1);
        var packed;
        try { packed = b64decode(body); } catch (e) { return value; }
        var iv = packed.subarray(0, 12);
        var tag = packed.subarray(12, 28);
        var ct = packed.subarray(28);
        var aad = isV2 ? encoder.encode(path + '\n' + field) : new Uint8Array(0);
        // v1 (AADなし) は lockout 旧形式。AAD 空で検証する。
        for (var i = 0; i < candidates.length; i++) {
            try {
                var plain = gcmDecrypt(candidates[i], iv, ct, tag, isV2 ? aad : new Uint8Array(0));
                var text = decoder.decode(plain);
                return isJson ? JSON.parse(text) : text;
            } catch (e) { /* 次の鍵を試す */ }
        }
        return value; // 復号不可: 暗号文のまま (画面にそのまま出るが壊れない)
    }

    // 文書データ全体の変換 (ファサードから呼ばれる)
    function transformDoc(path, data, mode) {
        if (!data || typeof data !== 'object') return data;
        var fields = fieldsForPath(path);
        if (!fields) return data;
        var tenantId = typeof data.tenantId === 'string' ? data.tenantId : currentTenantId;
        var out = null;
        for (var i = 0; i < fields.length; i++) {
            var f = fields[i];
            if (!(f in data)) continue;
            var v = data[f];
            if (v === null || v === undefined) continue;
            // Firestore センチネル (serverTimestamp 等) は触らない
            if (typeof v === 'object' && v !== null && !Array.isArray(v) &&
                Object.prototype.toString.call(v) !== '[object Object]') continue;
            var converted = mode === 'encrypt'
                ? encryptValue(tenantId, path, f, v)
                : decryptValue(tenantId, path, f, v);
            if (converted !== v) {
                if (!out) { out = {}; for (var k in data) out[k] = data[k]; }
                out[f] = converted;
            }
        }
        return out || data;
    }

    window.FieldCrypto = {
        GAS_URL: GAS_URL,
        ENCRYPTED_FIELDS: ENCRYPTED_FIELDS,
        isEncryptedValue: isEncryptedValue,
        ensureKey: ensureKey,
        createKey: createKey,
        setKey: setKey,
        clearKeys: clearKeys,
        hasKey: function (tenantId) {
            // tenantId 指定時はそのテナントの鍵があるかだけを見る
            // (現在テナントの鍵で代用すると他テナント分を取りに行かなくなる)
            return tenantId ? !!keys[tenantId]
                : !!(currentTenantId && keys[currentTenantId]);
        },
        hasAnyKey: function () { return Object.keys(keys).length > 0; },
        lastKeyError: function () { return lastKeyError; },
        setCurrentTenant: function (tenantId) { currentTenantId = tenantId; },
        encryptDoc: function (path, data) { return transformDoc(path, data, 'encrypt'); },
        decryptDoc: function (path, data) { return transformDoc(path, data, 'decrypt'); },
        // テスト用
        _gcmEncrypt: gcmEncrypt,
        _gcmDecrypt: gcmDecrypt,
        _encryptValue: encryptValue,
        _decryptValue: decryptValue
    };
})();
