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
// 鍵が未作成・取得できない場合は、暗号化対象フィールドを含む書き込みを
// 拒否する (fail-closed)。平文で保存して後から暗号化する運用はしない。
// 対象フィールドを含まない更新・削除・既に暗号文の値の再保存は止めない。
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
    var TENANT_STORAGE_KEY = '_gb_tk_tenant_v1';

    // ---------------------------------------------------------------
    // 暗号化対象フィールド (コレクション名 -> フィールド名リスト)
    // サブコレクションは末尾のコレクション名で判定する。
    // ---------------------------------------------------------------
    var ENCRYPTED_FIELDS = {
        users: ['name', 'displayName', 'kana', 'email', 'attendanceNumber', 'gakutalkBookmarks'],
        publicProfiles: ['name', 'displayName', 'email'],
        daily_records: ['studentName', 'mood', 'temperature', 'comment', 'handlingNote', 'handledByName', 'symptoms', 'note'],
        attendance: ['studentName', 'reason', 'note', 'comment'],
        messages: ['text', 'senderName', 'senderEmail', 'replyTo', 'mentionNames', 'attachments', 'audioData', 'pollOptions'],
        submissions: ['studentName', 'comment', 'feedback', 'url', 'fileName', 'content', 'answer'],
        // scores は既存小テストと CBT (cbtExams/*/scores) で共用。
        // perQuestion / comments は CBT 用の追加 (既存フィールドは維持)。
        scores: ['studentName', 'comment', 'feedback', 'score', 'maxScore', 'answers', 'perQuestion', 'comments'],
        quizAnswers: ['studentName', 'answers', 'comment'],
        // CBT (2026-12-26)。サブコレクション key は既存小テストと共用のため
        // explanations を追加する。voidReason は受験無効化の理由。
        cbtExams: ['title', 'description', 'questions', 'publishedAnswers', 'publishedExplanations', 'authorName'],
        content: ['questions'],
        published: ['answers', 'explanations'],
        cbtAttempts: ['answers', 'studentName', 'voidReason'],
        cbtQuestionBank: ['text', 'choices', 'answer', 'explanation', 'authorName'],
        supportTickets: ['subject', 'body', 'email', 'name', 'senderName'],
        channels: ['name', 'topic', 'description', 'memberNames'],
        dmIndex: ['partnerName', 'lastMessage'],
        channelIndex: ['partnerName', 'channelName', 'lastMessage'],
        announcements: ['title', 'body', 'content', 'authorName', 'createdByName', 'senderName'],
        emergencyAnnouncements: ['title', 'body', 'content', 'authorName', 'createdByName'],
        auditLogs: ['actorName', 'targetName', 'targetId', 'detail', 'details', 'description', 'email'],
        // whitelist は対象外: 文書ID自体がメールアドレスで、email フィールドを
        // 暗号化するとルールの email==文書ID 照合と重複確認クエリが壊れる。
        assignments: ['title', 'description', 'instructions', 'content', 'authorName', 'createdByName'],
        quizzes: ['title', 'description', 'questions', 'publishedAnswers', 'authorName', 'createdByName'],
        key: ['answers', 'explanations'],
        quizKeys: ['answers', 'correctAnswers', 'explanations'],
        surveys: ['title', 'description', 'questions', 'options', 'authorName'],
        responses: ['answers', 'choice', 'comment', 'name', 'studentName', 'respondentName'],
        materials: ['title', 'description', 'url', 'fileName', 'authorName'],
        schoolEvents: ['title', 'description', 'location', 'note'],
        events: ['title', 'description', 'location', 'note'],
        meetings: ['title', 'hostName', 'endedByName', 'createdByName', 'description'],
        participants: ['name', 'displayName', 'caption', 'email'],
        classes: ['homeroomTeacherName'],
        schools: ['address', 'phone'],
        tenants: ['contactName', 'contactEmail'],
        portal_links: ['title', 'url', 'description'],
        active_boards: ['title', 'name', 'boardName', 'ownerName', 'content'],
        activities: ['title', 'description', 'studentName', 'comment', 'content'],
        confirmations: ['name', 'studentName', 'comment'],
        reads: ['name', 'userName', 'studentName'],
        parentMessages: ['body', 'text', 'senderName', 'fromName', 'studentName'],
        class_posts: ['title', 'body', 'content', 'authorName', 'createdByName'],
        posts: ['title', 'body', 'content', 'authorName', 'createdByName'],
        scheduleOverrides: ['title', 'note', 'description', 'subjectName', 'periods'],
        // 出欠カレンダー (schools/{schoolId}/calendarDays)。祝日・行事名を暗号化する
        calendarDays: ['title'],
        // 転校移行の引継ぎ予約 (移行先テナント鍵で暗号化)
        transferImports: ['payload'],
        timetable: ['subjectName', 'note', 'teacherName']
    };

    // 旧形式で暗号化済みの pollVotes を読めるようにする復号専用対象。
    // 新規書き込みは平文マップ (ルールが本人キーだけの変更を検証する)。
    var LEGACY_DECRYPT_FIELDS = { messages: ['pollVotes'] };

    function fieldsForPath(path, mode) {
        if (!path) return null;
        var parts = String(path).split('/');
        // 文書パス (偶数要素) のコレクション名は末尾-1
        var coll = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
        var fields = ENCRYPTED_FIELDS[coll] || null;
        if (mode === 'decrypt' && LEGACY_DECRYPT_FIELDS[coll]) {
            fields = (fields || []).concat(LEGACY_DECRYPT_FIELDS[coll]);
        }
        return fields;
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
    var cacheUid = null;      // 鍵キャッシュの所有者 uid
    var cacheExp = 0;         // 鍵キャッシュの期限 (ms epoch)。最終取得 + TTL
    var cacheFetchedAt = 0;   // GAS から最後に鍵を取得した時刻 (ms epoch)
    // キャッシュ鍵の有効期間: 最終取得から12時間 (MFA トークン期限以下)。
    // GAS 障害時はこの期間内だけキャッシュ鍵で継続し、期限切れは遮断する。
    // 期間を延ばすのは GAS からの再取得成功時だけ (bindUser では延ばさない)。
    var KEY_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
    var currentTenantId = null;
    var noKeyTenants = {};

    function loadCache() {
        try {
            var raw = sessionStorage.getItem(STORAGE_KEY);
            if (!raw) return;
            var obj = JSON.parse(raw);
            // uid・期限の無い旧形式キャッシュは破棄する (所有者不明の鍵を使わない)
            if (!obj || typeof obj.uid !== 'string' || !obj.exp || obj.exp <= Date.now()
                || !obj.keys || typeof obj.keys !== 'object') {
                sessionStorage.removeItem(STORAGE_KEY);
                return;
            }
            cacheUid = obj.uid;
            cacheExp = obj.exp;
            cacheFetchedAt = (typeof obj.fetchedAt === 'number' && obj.fetchedAt > 0)
                ? obj.fetchedAt : Math.max(0, obj.exp - KEY_CACHE_TTL_MS);
            Object.keys(obj.keys).forEach(function (tid) {
                var k = b64decode(obj.keys[tid]);
                if (k.length === 32) keys[tid] = k;
            });
        } catch (e) { /* ignore */ }
    }
    function saveCache() {
        try {
            if (!cacheUid) return;
            var obj = { uid: cacheUid, exp: cacheExp, fetchedAt: cacheFetchedAt, keys: {} };
            Object.keys(keys).forEach(function (tid) { obj.keys[tid] = b64encode(keys[tid]); });
            sessionStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
        } catch (e) { /* ignore */ }
    }
    // 現在テナントは所有者 uid と組でだけ永続化する (共有端末・同一タブで
    // 別ユーザーが前ユーザーのテナントを引き継がないため)。所有者未確定の
    // 間はメモリ上だけに保持し、bindUser の時点で永続化する。
    function persistCurrentTenant() {
        try {
            if (currentTenantId && cacheUid) {
                sessionStorage.setItem(TENANT_STORAGE_KEY,
                    JSON.stringify({ uid: cacheUid, tenantId: currentTenantId }));
            } else {
                sessionStorage.removeItem(TENANT_STORAGE_KEY);
            }
        } catch (e) { /* ignore */ }
    }
    function loadCurrentTenant() {
        try {
            var raw = sessionStorage.getItem(TENANT_STORAGE_KEY);
            if (!raw) return;
            var obj = JSON.parse(raw);
            // uid の無い旧形式・別ユーザーの値は破棄する
            if (!obj || typeof obj !== 'object' || obj.uid !== cacheUid
                || typeof obj.tenantId !== 'string' || !obj.tenantId) {
                sessionStorage.removeItem(TENANT_STORAGE_KEY);
                return;
            }
            currentTenantId = obj.tenantId;
        } catch (e) {
            try { sessionStorage.removeItem(TENANT_STORAGE_KEY); } catch (e2) { /* ignore */ }
        }
    }
    // 鍵の所有者を確定する。別ユーザー・期限切れなら既存鍵を全て消す。
    function bindUser(uid) {
        if (!uid) return;
        if (cacheUid && cacheUid !== uid) clearKeys();
        if (cacheExp && cacheExp <= Date.now()) clearKeys();
        cacheUid = uid;
        // 期限はここでは延ばさない。延ばすのは GAS からの取得成功時
        // (setKey) だけにし、「最終取得から TTL」を守る。
        persistCurrentTenant();
    }
    function cacheValidFor(uid) {
        return !!uid && cacheUid === uid && cacheExp > Date.now();
    }
    function expireCacheIfNeeded() {
        if (cacheExp && cacheExp <= Date.now() && Object.keys(keys).length) clearKeys();
    }
    // 認証済みユーザーが分かる場面では、キャッシュ鍵の所有者と一致しない
    // 鍵を一切使わせない (同一タブでユーザーが切り替わった場合など)。
    // 戻り値 true = 所有者不一致で鍵を消去した。
    function dropKeysIfOwnerMismatch(uid) {
        var currentUid = uid || null;
        if (!currentUid) {
            try {
                if (typeof window !== 'undefined' && window.auth && window.auth.currentUser) {
                    currentUid = window.auth.currentUser.uid;
                }
            } catch (e) { /* ignore */ }
        }
        if (currentUid && cacheUid && cacheUid !== currentUid) {
            clearKeys();
            return true;
        }
        return false;
    }
    loadCache();
    loadCurrentTenant();

    function setKey(tenantId, base64Key) {
        var k = b64decode(base64Key);
        if (k.length !== 32) throw new Error('field-crypto: invalid key length');
        keys[tenantId] = k;
        delete noKeyTenants[tenantId];
        // 取得成功の時刻を起点に期限を更新する (GAS 障害時の継続判定用)。
        cacheFetchedAt = Date.now();
        cacheExp = cacheFetchedAt + KEY_CACHE_TTL_MS;
        saveCache();
    }

    // GAS に届かない・拒否された場合のキャッシュ継続可否。
    // 所有者が一致し、最終取得から TTL 内で、対象テナントの鍵がある
    // 場合だけ true。別ユーザー・期限切れ・鍵なしは従来どおり遮断する。
    function cacheUsableFor(user, tenantId) {
        var uid = user && user.uid;
        if (!uid || !cacheValidFor(uid)) return false;
        if (tenantId) return !!keys[tenantId];
        return !!(currentTenantId && keys[currentTenantId]);
    }

    // GAS 呼び出し共通: 応答が返らない場合に Promise が永久に解決せず
    // 画面が「読み込み中」のまま止まるのを防ぐため、20秒で打ち切る。
    function fetchGas(payload) {
        var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        var timer = controller ? setTimeout(function () { controller.abort(); }, 20000) : null;
        var opts = {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(payload)
        };
        if (controller) opts.signal = controller.signal;
        return fetch(GAS_URL, opts).then(function (res) {
            if (timer) clearTimeout(timer);
            return res.json();
        }, function (e) {
            if (timer) clearTimeout(timer);
            throw e;
        });
    }

    // GAS から鍵を取得する。user は Firebase User (getIdToken 必須)。
    // tenantId 省略時は所属テナント。戻り値: true=鍵あり false=未発行/取得不可
    var lastKeyError = null;
    function ensureKey(user, tenantId) {
        if (user && user.uid) bindUser(user.uid);
        if (tenantId && keys[tenantId] && cacheValidFor(user && user.uid)) { currentTenantId = tenantId; persistCurrentTenant(); return Promise.resolve(true); }
        if (!tenantId && currentTenantId && keys[currentTenantId] && cacheValidFor(user && user.uid)) return Promise.resolve(true);
        if (!GAS_URL || !user || typeof user.getIdToken !== 'function') {
            // GAS未設定は平文運用の構成として区別する (auth.js の判定用)。
            lastKeyError = 'not-configured';
            return Promise.resolve(false);
        }
        return user.getIdToken().then(function (idToken) {
            return fetchGas({ action: 'getKey', idToken: idToken, tenantId: tenantId || undefined, mfaToken: (window.AdminMfa && window.AdminMfa.token(user.uid)) || undefined });
        }).then(function (data) {
            var keyB64 = data && (data.keyBase64 || data.key);
            if (data && data.ok && keyB64 && data.tenantId) {
                // 要求したテナントと違う鍵が返ったら使わない (取り違え防止)
                if (tenantId && data.tenantId !== tenantId) {
                    lastKeyError = 'tenant-mismatch';
                    console.warn('FieldCrypto getKey tenant mismatch');
                    return false;
                }
                setKey(data.tenantId, keyB64);
                currentTenantId = data.tenantId;
                persistCurrentTenant();
                lastKeyError = null;
                return true;
            }
            if (data && data.ok && data.noKey) {
                if (tenantId) noKeyTenants[tenantId] = true;
                lastKeyError = 'noKey';
                return false;
            }
            lastKeyError = (data && (data.reason || data.detail)) || 'unknown';
            console.warn('FieldCrypto getKey failed:', lastKeyError);
            // GAS 障害・一時拒否でも、所有者一致かつ最終取得から TTL 内の
            // キャッシュ鍵があれば継続する (期限切れ・別ユーザーは遮断)。
            // GAS が明示した noKey / tenant-mismatch では継続しない
            // (上の分岐で return 済み)。
            if (cacheUsableFor(user, tenantId)) {
                lastKeyError = 'gas-unreachable-using-cache';
                return true;
            }
            return false;
        }).catch(function (e) {
            lastKeyError = String(e && e.message || e);
            console.warn('FieldCrypto getKey error:', lastKeyError);
            if (cacheUsableFor(user, tenantId)) {
                lastKeyError = 'gas-unreachable-using-cache';
                return true;
            }
            return false;
        });
    }

    // super_admin 用: 全テナントの鍵を一括取得する (GAS getAllKeys)。
    // 横断閲覧 (サポートチケット・テナント管理者一覧等) で enc:v2 のまま
    // 表示されるのを防ぐ。戻り値 { ok, count, newly, missing, corrupt }。
    var allKeysPromise = null;
    var allKeysUid = null;
    var allKeysPending = false;
    function ensureAllKeys(user, opts) {
        if (user && user.uid) bindUser(user.uid);
        if (opts && opts.force && !allKeysPending) allKeysPromise = null;
        // 解決済み Promise の使い回しは、鍵がまだ有効に保持されている
        // 場合だけにする (期限切れ・消去後に「取得済み」と誤認しない)
        if (allKeysPromise && allKeysUid === (user && user.uid)
            && (allKeysPending
                || (cacheValidFor(user && user.uid) && Object.keys(keys).length))) return allKeysPromise;
        if (allKeysPromise && allKeysUid !== (user && user.uid)) { allKeysPromise = null; allKeysPending = false; }
        allKeysUid = user && user.uid;
        if (!GAS_URL || !user || typeof user.getIdToken !== 'function') {
            lastKeyError = 'not-configured';
            return Promise.resolve({ ok: false, count: 0, newly: 0, missing: [], corrupt: [] });
        }
        allKeysPending = true;
        allKeysPromise = user.getIdToken().then(function (idToken) {
            return fetchGas({ action: 'getAllKeys', idToken: idToken,
                mfaToken: (window.AdminMfa && window.AdminMfa.token(user.uid)) || undefined });
        }).then(function (data) {
            allKeysPending = false;
            if (!data || !data.ok || !data.keys || typeof data.keys !== 'object') {
                lastKeyError = (data && (data.reason || data.detail)) || 'unknown';
                console.warn('FieldCrypto getAllKeys failed:', lastKeyError);
                allKeysPromise = null; // MFA 通過後などに再試行できるようにする
                // GAS 障害時: 所有者一致かつ TTL 内のキャッシュ鍵があれば
                // 継続する (degraded。未発行テナントの有無は不明のため
                // missing は空で返し、発行UI側は再確認を促す)。
                if (cacheValidFor(user && user.uid) && Object.keys(keys).length) {
                    lastKeyError = 'gas-unreachable-using-cache';
                    return { ok: true, degraded: true, count: Object.keys(keys).length,
                        newly: 0, missing: [], corrupt: [] };
                }
                return { ok: false, count: 0, newly: 0, missing: [], corrupt: [] };
            }
            var newly = 0;
            Object.keys(data.keys).forEach(function (tid) {
                if (!keys[tid]) newly++;
                try { setKey(tid, data.keys[tid]); } catch (e) { /* 壊れた鍵は GAS 側で除外済み */ }
            });
            return { ok: true, count: Object.keys(data.keys).length, newly: newly,
                missing: data.missing || [], corrupt: data.corrupt || [] };
        }).catch(function (e) {
            allKeysPending = false;
            lastKeyError = String(e && e.message || e);
            console.warn('FieldCrypto getAllKeys error:', lastKeyError);
            allKeysPromise = null;
            if (cacheValidFor(user && user.uid) && Object.keys(keys).length) {
                lastKeyError = 'gas-unreachable-using-cache';
                return { ok: true, degraded: true, count: Object.keys(keys).length,
                    newly: 0, missing: [], corrupt: [] };
            }
            return { ok: false, count: 0, newly: 0, missing: [], corrupt: [] };
        });
        return allKeysPromise;
    }

    // super_admin 用: テナント鍵を新規発行する
    function createKey(user, tenantId) {
        if (user && user.uid) bindUser(user.uid);
        if (!GAS_URL) return Promise.reject(new Error('tenant-key GAS URL 未設定'));
        return user.getIdToken().then(function (idToken) {
            return fetchGas({ action: 'createKey', idToken: idToken, tenantId: tenantId, mfaToken: (window.AdminMfa && window.AdminMfa.token(user.uid)) || undefined });
        }).then(function (data) {
            if (data && data.ok) return ensureKey(user, tenantId).then(function () { return data; });
            return data;
        });
    }

    function clearKeys() {
        keys = {};
        cacheUid = null;
        cacheExp = 0;
        cacheFetchedAt = 0;
        allKeysPromise = null;
        allKeysUid = null;
        allKeysPending = false;
        currentTenantId = null;
        try { sessionStorage.removeItem(STORAGE_KEY); sessionStorage.removeItem(TENANT_STORAGE_KEY); } catch (e) { /* ignore */ }
    }

    // ---------------------------------------------------------------
    // 値の暗号化/復号
    // ---------------------------------------------------------------
    function encryptValue(tenantId, path, field, value) {
        if (value === null || value === undefined) return value;
        if (isEncryptedValue(value)) return value;
        var key = tenantId ? keys[tenantId] : (currentTenantId && keys[currentTenantId]);
        if (!key) {
            // fail-closed: 平文のまま保存しない。呼び出し側の書き込みを失敗させる。
            var err = new Error('暗号化キーを取得できないため保存できません。' +
                '再ログインするか、管理者にテナント鍵の発行を依頼してください。');
            err.code = 'field-crypto/no-key';
            throw err;
        }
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
        expireCacheIfNeeded();
        dropKeysIfOwnerMismatch(null);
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
        expireCacheIfNeeded();
        // 別ユーザーのキャッシュ鍵では暗号化も復号もしない。暗号化は
        // 鍵なしとして fail-closed になり、復号は暗号文のまま返る。
        dropKeysIfOwnerMismatch(null);
        if (!data || typeof data !== 'object') return data;
        var fields = fieldsForPath(path, mode);
        if (!fields) return data;
        if (mode === 'encrypt') {
            // 'memberNames.<uid>' のようなドット記法は暗号化を迂回して平文が
            // 漏れる/文字列化した暗号文への部分更新で失敗するため禁止する。
            // 対象フィールドは全体オブジェクトで更新すること。
            for (var dk in data) {
                var dot = dk.indexOf('.');
                if (dot > 0 && fields.indexOf(dk.slice(0, dot)) !== -1) {
                    var err3 = new Error('暗号化フィールドの部分更新はできません: ' + dk);
                    err3.code = 'field-crypto/dotted-update';
                    throw err3;
                }
            }
        }
        var tenantId = typeof data.tenantId === 'string' ? data.tenantId : currentTenantId;
        if (!tenantId) {
            var tids = Object.keys(keys);
            if (tids.length === 1) tenantId = tids[0];
        }
        var out = null;
        for (var i = 0; i < fields.length; i++) {
            var f = fields[i];
            if (!(f in data)) continue;
            var v = data[f];
            if (v === null || v === undefined || v === '') continue;
            // Firestore センチネル (serverTimestamp 等) は触らない
            if (typeof v === 'object' && v !== null && !Array.isArray(v) &&
                Object.prototype.toString.call(v) !== '[object Object]') continue;
            if (mode === 'encrypt' && isEncryptedValue(v)) {
                // 暗号文の再保存は、同じ文書・同じフィールドで復号できる場合だけ許す。
                // 別文書へコピーされた暗号文 (AAD不一致) や鍵なし状態での再保存は
                // 永久に復号不能なデータを生むため、保存を止める。
                var probe = decryptValue(tenantId, path, f, v);
                if (isEncryptedValue(probe)) {
                    var err2 = new Error('暗号化データを読み取れないため保存できません。' +
                        '再ログインしてから、もう一度お試しください。');
                    err2.code = 'field-crypto/undecryptable';
                    throw err2;
                }
                continue;
            }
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

    // ---------------------------------------------------------------
    // 端末内下書き (localStorage) の暗号化
    // 正解・記述回答を含む下書きを平文で残さないため、テナント鍵で
    // AES-256-GCM 暗号化する。AAD に所有者 uid と保存キーを含めるので、
    // 別ユーザーが同じ端末で開いても復号できず、別キーへの移植もできない。
    // 鍵が無い・所有者が違う場合は例外 (呼び出し側は保存失敗として扱い、
    // 平文保存へは決して落とさない)。
    // ---------------------------------------------------------------
    var LOCAL_DRAFT_PREFIX = 'enc:local:v1:';
    function localDraftKeyCandidates(uid) {
        expireCacheIfNeeded();
        if (!uid || cacheUid !== uid || cacheExp <= Date.now()) return [];
        var out = [];
        if (currentTenantId && keys[currentTenantId]) out.push(keys[currentTenantId]);
        Object.keys(keys).forEach(function (tid) {
            if (out.indexOf(keys[tid]) < 0) out.push(keys[tid]);
        });
        return out;
    }
    function encryptLocalDraft(uid, storageKey, value) {
        var candidates = localDraftKeyCandidates(uid);
        if (!candidates.length) {
            var err = new Error('暗号化キーを取得できないため下書きを保存できません。');
            err.code = 'field-crypto/no-key';
            throw err;
        }
        var plain = encoder.encode(JSON.stringify(value));
        var iv = new Uint8Array(12);
        crypto.getRandomValues(iv);
        var aad = encoder.encode('local-draft\n' + uid + '\n' + storageKey);
        var enc = gcmEncrypt(candidates[0], iv, plain, aad);
        var packed = new Uint8Array(12 + 16 + enc.ct.length);
        packed.set(iv, 0);
        packed.set(enc.tag, 12);
        packed.set(enc.ct, 28);
        return LOCAL_DRAFT_PREFIX + b64encode(packed);
    }
    function decryptLocalDraft(uid, storageKey, value) {
        if (typeof value !== 'string' || value.indexOf(LOCAL_DRAFT_PREFIX) !== 0) return null;
        var candidates = localDraftKeyCandidates(uid);
        if (!candidates.length) return null;
        var packed;
        try { packed = b64decode(value.slice(LOCAL_DRAFT_PREFIX.length)); } catch (e) { return null; }
        if (packed.length < 29) return null;
        var aad = encoder.encode('local-draft\n' + uid + '\n' + storageKey);
        for (var i = 0; i < candidates.length; i++) {
            try {
                var plain = gcmDecrypt(candidates[i], packed.subarray(0, 12),
                    packed.subarray(28), packed.subarray(12, 28), aad);
                var parsed = JSON.parse(decoder.decode(plain));
                return (parsed && typeof parsed === 'object') ? parsed : null;
            } catch (e) { /* 次の鍵を試す (super_admin の複数テナント鍵) */ }
        }
        return null;
    }

    window.FieldCrypto = {
        GAS_URL: GAS_URL,
        ENCRYPTED_FIELDS: ENCRYPTED_FIELDS,
        isEncryptedValue: isEncryptedValue,
        ensureKey: ensureKey,
        ensureAllKeys: ensureAllKeys,
        createKey: createKey,
        setKey: setKey,
        clearKeys: clearKeys,
        bindUser: bindUser,
        hasKey: function (tenantId, uid) {
            // tenantId 指定時はそのテナントの鍵があるかだけを見る
            // (現在テナントの鍵で代用すると他テナント分を取りに行かなくなる)。
            // uid 指定時は所有者と期限も照合する (別ユーザーのキャッシュ鍵を
            // 「取得済み」と誤認して鍵取得を省略しないため)。
            expireCacheIfNeeded();
            dropKeysIfOwnerMismatch(uid || null);
            if (uid && !cacheValidFor(uid)) return false;
            return tenantId ? !!keys[tenantId]
                : !!(currentTenantId && keys[currentTenantId]);
        },
        hasAnyKey: function (uid) {
            expireCacheIfNeeded();
            dropKeysIfOwnerMismatch(uid || null);
            if (uid && !cacheValidFor(uid)) return false;
            return Object.keys(keys).length > 0;
        },
        cacheOwnerUid: function () { return cacheUid; },
        // 鍵キャッシュの状態 (発行UI・障害時の案内表示用)。鍵自体は含めない。
        KEY_CACHE_TTL_MS: KEY_CACHE_TTL_MS,
        cacheStatus: function (uid) {
            expireCacheIfNeeded();
            return {
                ownerUid: cacheUid,
                ownerMatches: !!uid && cacheUid === uid,
                fetchedAt: cacheFetchedAt || null,
                expiresAt: cacheExp || null,
                remainingMs: cacheExp ? Math.max(0, cacheExp - Date.now()) : 0,
                tenantIds: Object.keys(keys),
                usable: !!uid && cacheValidFor(uid) && Object.keys(keys).length > 0
            };
        },
        encryptLocalDraft: encryptLocalDraft,
        decryptLocalDraft: decryptLocalDraft,
        lastKeyError: function () { return lastKeyError; },
        setCurrentTenant: function (tenantId) {
            currentTenantId = tenantId || null;
            persistCurrentTenant();
        },
        encryptDoc: function (path, data) { return transformDoc(path, data, 'encrypt'); },
        decryptDoc: function (path, data) { return transformDoc(path, data, 'decrypt'); },
        // テスト用
        _gcmEncrypt: gcmEncrypt,
        _gcmDecrypt: gcmDecrypt,
        _encryptValue: encryptValue,
        _decryptValue: decryptValue
    };
})();
