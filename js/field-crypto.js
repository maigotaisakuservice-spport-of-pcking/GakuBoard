// 対象項目は鍵が取れない場合に平文で保存・表示しない（失敗時は拒否）。
(function () {
    'use strict';

    var WORKER_URL = 'https://gakuboard-tenant-key.gakuboard.workers.dev/';
    var FALLBACK_URL = 'https://script.google.com/macros/s/AKfycbyWN9GRb74jFfxdSt14eEJJ1EF5a_sgLwBZRyVWFgaa3toyzBl6wcNzg_CcaIUSec8o/exec';
    var GAS_URL = WORKER_URL;
    var STORAGE_KEY = '_gb_tk_v1';
    var TENANT_STORAGE_KEY = '_gb_tk_tenant_v1';

    var ENCRYPTED_FIELDS = {
        users: ['name', 'displayName', 'kana', 'email', 'attendanceNumber', 'gakutalkBookmarks'],
        publicProfiles: ['name', 'displayName', 'email'],
        daily_records: ['studentName', 'mood', 'temperature', 'comment', 'handlingNote', 'handledByName', 'symptoms', 'note'],
        attendance: ['studentName', 'reason', 'note', 'comment'],
        messages: ['text', 'senderName', 'senderEmail', 'replyTo', 'mentionNames', 'attachments', 'audioData', 'pollOptions'],
        submissions: ['studentName', 'comment', 'feedback', 'url', 'fileName', 'content', 'answer'],
        scores: ['studentName', 'comment', 'feedback', 'score', 'maxScore', 'answers', 'perQuestion', 'comments'],
        quizAnswers: ['studentName', 'answers', 'comment'],
        cbtExams: ['title', 'description', 'questions', 'publishedAnswers', 'publishedExplanations', 'authorName'],
        content: ['questions'],
        published: ['answers', 'explanations'],
        cbtAttempts: ['answers', 'studentName', 'voidReason'],
        cbtQuestionBank: ['text', 'choices', 'answer', 'explanation', 'authorName'],
        supportTickets: ['subject', 'body', 'email', 'name', 'senderName'],
        channels: ['name', 'topic', 'description', 'memberNames', 'title', 'body', 'text', 'note', 'url', 'iconUrl'],
        dmIndex: ['partnerName', 'lastMessage'],
        channelIndex: ['partnerName', 'channelName', 'lastMessage'],
        announcements: ['title', 'body', 'content', 'authorName', 'createdByName', 'senderName', 'description', 'text', 'name', 'topic', 'note', 'url', 'iconUrl'],
        emergencyAnnouncements: ['title', 'body', 'content', 'authorName', 'createdByName'],
        auditLogs: ['actorName', 'targetName', 'targetId', 'detail', 'details', 'description', 'email'],
        assignments: ['title', 'description', 'instructions', 'content', 'authorName', 'createdByName', 'body', 'text', 'name', 'topic', 'note', 'url', 'iconUrl'],
        quizzes: ['title', 'description', 'questions', 'publishedAnswers', 'authorName', 'createdByName', 'body', 'text', 'name', 'topic', 'note', 'url', 'iconUrl'],
        key: ['answers', 'explanations'],
        quizKeys: ['answers', 'correctAnswers', 'explanations'],
        surveys: ['title', 'description', 'questions', 'options', 'authorName', 'body', 'text', 'name', 'topic', 'note', 'url', 'iconUrl'],
        responses: ['answers', 'choice', 'comment', 'name', 'studentName', 'respondentName'],
        materials: ['title', 'description', 'url', 'fileName', 'authorName', 'body', 'text', 'name', 'topic', 'note', 'iconUrl'],
        schoolEvents: ['title', 'description', 'location', 'note', 'body', 'text', 'name', 'topic', 'url', 'iconUrl'],
        events: ['title', 'description', 'location', 'note', 'body', 'text', 'name', 'topic', 'url', 'iconUrl'],
        meetings: ['title', 'hostName', 'endedByName', 'createdByName', 'description'],
        participants: ['name', 'displayName', 'caption', 'email'],
        classes: ['name', 'homeroomTeacherName'],
        schools: ['name', 'address', 'phone'],
        tenants: ['name', 'contactName', 'contactEmail'],
        portal_links: ['title', 'titleRuby', 'url', 'description', 'body', 'text', 'name', 'topic', 'note', 'iconUrl'],
        active_boards: ['title', 'name', 'boardName', 'ownerName', 'content'],
        activities: ['title', 'description', 'studentName', 'comment', 'content'],
        confirmations: ['name', 'studentName', 'comment'],
        reads: ['name', 'userName', 'studentName'],
        parentMessages: ['body', 'text', 'senderName', 'fromName', 'studentName'],
        class_posts: ['title', 'body', 'content', 'authorName', 'createdByName', 'description', 'text', 'name', 'topic', 'note', 'url', 'iconUrl'],
        posts: ['title', 'body', 'content', 'authorName', 'createdByName', 'description', 'text', 'name', 'topic', 'note', 'url', 'iconUrl'],
        scheduleOverrides: ['title', 'note', 'description', 'subjectName', 'periods'],
        calendarDays: ['title'],
        transferImports: ['payload'],
        timetable: ['subjectName', 'note', 'teacherName'],
        // Webhook URL は秘密情報のため暗号化して保存する（旧平文は読取可、次回保存で暗号化）。
        private_config: ['webhookUrl']
    };

    var LEGACY_DECRYPT_FIELDS = { messages: ['pollVotes'] };

    function fieldsForPath(path, mode) {
        if (!path) return null;
        var parts = String(path).split('/');
        var coll = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
        var fields = ENCRYPTED_FIELDS[coll] || null;
        if (mode === 'decrypt' && LEGACY_DECRYPT_FIELDS[coll]) {
            fields = (fields || []).concat(LEGACY_DECRYPT_FIELDS[coll]);
        }
        return fields;
    }

    var SBOX = (function () {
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

    function expandKey(key) {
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

    function aesBlock(w, input) {
        var s = new Uint8Array(16);
        for (var i = 0; i < 16; i++) s[i] = input[i] ^ w[i];
        for (var round = 1; round <= 14; round++) {
            var t = new Uint8Array(16);
            for (var r = 0; r < 4; r++) {
                for (var c = 0; c < 4; c++) {
                    t[c * 4 + r] = SBOX[s[((c + r) % 4) * 4 + r]];
                }
            }
            s = t;
            if (round < 14) {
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

    function gcmCrypt(w, iv, data) {
        var counter = new Uint8Array(16);
        counter.set(iv);
        counter[15] = 1;
        var out = new Uint8Array(data.length);
        for (var off = 0; off < data.length; off += 16) {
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

    var keys = {};
    var cacheUid = null;
    var cacheExp = 0;
    var cacheFetchedAt = 0;
    // 鍵キャッシュは最長4時間。管理者はMFAセッション期限（最長4時間）にも合わせる。
    var KEY_CACHE_TTL_MS = 4 * 60 * 60 * 1000;
    var LEGACY_KEY_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
    var currentTenantId = null;
    var noKeyTenants = {};

    // Worker側の冪等（requestId）用。形式は英数・_- の8〜128文字。
    function newRequestId() {
        try {
            if (window.crypto && typeof window.crypto.randomUUID === 'function') {
                return window.crypto.randomUUID();
            }
        } catch (e) { }
        var bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        var out = '';
        bytes.forEach(function (b) {
            out += ('0' + b.toString(16)).slice(-2);
        });
        return out;
    }

    function loadCache() {
        try {
            var raw = sessionStorage.getItem(STORAGE_KEY);
            if (!raw) return;
            var obj = JSON.parse(raw);
            if (!obj || typeof obj.uid !== 'string' || !obj.exp || obj.exp <= Date.now()
                || !obj.keys || typeof obj.keys !== 'object') {
                sessionStorage.removeItem(STORAGE_KEY);
                return;
            }
            cacheUid = obj.uid;
            cacheFetchedAt = (typeof obj.fetchedAt === 'number' && obj.fetchedAt > 0)
                ? obj.fetchedAt : Math.max(0, obj.exp - LEGACY_KEY_CACHE_TTL_MS);
            // 旧12時間キャッシュの移行: 取得時刻から4時間へ切り詰める。
            // 既に4時間を過ぎていれば期限切れとして扱い、次回取得で再発行する
            // （壊れるのではなく、通常の期限切れ経路で鍵を取り直す）。
            cacheExp = Math.min(obj.exp, cacheFetchedAt + KEY_CACHE_TTL_MS);
            if (cacheExp <= Date.now()) {
                cacheUid = null;
                cacheExp = 0;
                cacheFetchedAt = 0;
                sessionStorage.removeItem(STORAGE_KEY);
                return;
            }
            Object.keys(obj.keys).forEach(function (tid) {
                var k = b64decode(obj.keys[tid]);
                if (k.length === 32) keys[tid] = k;
            });
            if (cacheExp !== obj.exp) saveCache();
        } catch (e) { }
    }
    function saveCache() {
        try {
            if (!cacheUid) return;
            var obj = { uid: cacheUid, exp: cacheExp, fetchedAt: cacheFetchedAt, keys: {} };
            Object.keys(keys).forEach(function (tid) { obj.keys[tid] = b64encode(keys[tid]); });
            sessionStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
        } catch (e) { }
    }
    function persistCurrentTenant() {
        try {
            if (currentTenantId && cacheUid) {
                sessionStorage.setItem(TENANT_STORAGE_KEY,
                    JSON.stringify({ uid: cacheUid, tenantId: currentTenantId }));
            } else {
                sessionStorage.removeItem(TENANT_STORAGE_KEY);
            }
        } catch (e) { }
    }
    var TENANT_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
    function isValidTenantId(v) { return typeof v === 'string' && TENANT_ID_RE.test(v); }
    function loadCurrentTenant() {
        try {
            var raw = sessionStorage.getItem(TENANT_STORAGE_KEY);
            if (!raw) return;
            var obj = JSON.parse(raw);
            if (!obj || typeof obj !== 'object' || obj.uid !== cacheUid
                || !isValidTenantId(obj.tenantId)) {
                sessionStorage.removeItem(TENANT_STORAGE_KEY);
                return;
            }
            currentTenantId = obj.tenantId;
        } catch (e) {
            try { sessionStorage.removeItem(TENANT_STORAGE_KEY); } catch (e2) { }
        }
    }
    function bindUser(uid) {
        if (!uid) return;
        if (cacheUid && cacheUid !== uid) clearKeys();
        if (cacheExp && cacheExp <= Date.now()) clearKeys();
        cacheUid = uid;
        persistCurrentTenant();
    }
    function cacheValidFor(uid) {
        return !!uid && cacheUid === uid && cacheExp > Date.now();
    }
    function expireCacheIfNeeded() {
        if (cacheExp && cacheExp <= Date.now() && Object.keys(keys).length) clearKeys();
    }
    function dropKeysIfOwnerMismatch(uid) {
        var currentUid = uid || null;
        if (!currentUid) {
            try {
                if (typeof window !== 'undefined' && window.auth && window.auth.currentUser) {
                    currentUid = window.auth.currentUser.uid;
                }
            } catch (e) { }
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
        cacheFetchedAt = Date.now();
        cacheExp = cacheFetchedAt + KEY_CACHE_TTL_MS;
        // 管理者はMFAセッション期限を超えて鍵を保持しない。
        var mfaExp = (window.AdminMfa && typeof window.AdminMfa.expiresAt === 'function'
            && cacheUid) ? window.AdminMfa.expiresAt(cacheUid) : 0;
        if (mfaExp > cacheFetchedAt && mfaExp < cacheExp) cacheExp = mfaExp;
        saveCache();
    }

    function cacheUsableFor(user, tenantId) {
        var uid = user && user.uid;
        if (!uid || !cacheValidFor(uid)) return false;
        if (tenantId) return !!keys[tenantId];
        return !!(currentTenantId && keys[currentTenantId]);
    }

    function fetchGas(payload) {
        var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        var timer = controller ? setTimeout(function () { controller.abort(); }, 20000) : null;
        var opts = {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(payload)
        };
        if (controller) opts.signal = controller.signal;
        var req = (typeof window !== 'undefined' && window.GBWorkerFetch)
            ? window.GBWorkerFetch('tenant-key', WORKER_URL, FALLBACK_URL, opts, 20000)
            : fetch(WORKER_URL, opts);
        return req.then(function (res) {
            if (timer) clearTimeout(timer);
            return res.json();
        }, function (e) {
            if (timer) clearTimeout(timer);
            throw e;
        });
    }

    var lastKeyError = null;
    function ensureKey(user, tenantId) {
        if (user && user.uid) bindUser(user.uid);
        if (tenantId && keys[tenantId] && cacheValidFor(user && user.uid)) { currentTenantId = tenantId; persistCurrentTenant(); return Promise.resolve(true); }
        if (!tenantId && currentTenantId && keys[currentTenantId] && cacheValidFor(user && user.uid)) return Promise.resolve(true);
        if (!GAS_URL || !user || typeof user.getIdToken !== 'function') {
            lastKeyError = 'not-configured';
            return Promise.resolve(false);
        }
        return user.getIdToken().then(function (idToken) {
            return fetchGas({ action: 'getKey', idToken: idToken, tenantId: tenantId || undefined, mfaToken: (window.AdminMfa && window.AdminMfa.token(user.uid)) || undefined });
        }).then(function (data) {
            var keyB64 = data && (data.keyBase64 || data.key);
            if (data && data.ok && keyB64 && data.tenantId) {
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

    var allKeysPromise = null;
    var allKeysUid = null;
    var allKeysPending = false;
    function ensureAllKeys(user, opts) {
        if (user && user.uid) bindUser(user.uid);
        if (opts && opts.force && !allKeysPending) allKeysPromise = null;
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
                allKeysPromise = null;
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
                try { setKey(tid, data.keys[tid]); } catch (e) { }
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

    // createKeyの再送（通信失敗・busy後の再試行）では同じrequestIdを使い、
    // Worker側の冪等で二重発行を防ぐ。成功したら破棄し、次回は新しいIDにする。
    var pendingCreateKeyIds = {};
    function createKey(user, tenantId) {
        if (user && user.uid) bindUser(user.uid);
        if (!GAS_URL) return Promise.reject(new Error('tenant-key URL 未設定'));
        var pendingKey = (user && user.uid ? user.uid : '') + ':' + tenantId;
        if (!pendingCreateKeyIds[pendingKey]) {
            pendingCreateKeyIds[pendingKey] = newRequestId();
        }
        var requestId = pendingCreateKeyIds[pendingKey];
        return user.getIdToken().then(function (idToken) {
            return fetchGas({ action: 'createKey', idToken: idToken, tenantId: tenantId, requestId: requestId, mfaToken: (window.AdminMfa && window.AdminMfa.token(user.uid)) || undefined });
        }).then(function (data) {
            if (data && data.ok) {
                delete pendingCreateKeyIds[pendingKey];
                return ensureKey(user, tenantId).then(function () { return data; });
            }
            return data;
        });
    }

    // mfaStatusのexpiresAt等、外部で確定した期限へ鍵キャッシュを切り詰める。
    function capCacheExpiry(expiresAt) {
        if (typeof expiresAt !== 'number' || !(expiresAt > 0)) return;
        if (!cacheExp || expiresAt >= cacheExp) return;
        if (expiresAt <= Date.now()) {
            if (Object.keys(keys).length) clearKeys();
            return;
        }
        cacheExp = expiresAt;
        saveCache();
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
        v1ReadCount = 0;
        v1FailedCount = 0;
        try { sessionStorage.removeItem(STORAGE_KEY); sessionStorage.removeItem(TENANT_STORAGE_KEY); sessionStorage.removeItem(V1_STATS_KEY); } catch (e) { }
    }

    function encryptValue(tenantId, path, field, value) {
        if (value === null || value === undefined) return value;
        if (isEncryptedValue(value)) return value;
        var key = tenantId ? keys[tenantId] : (currentTenantId && keys[currentTenantId]);
        if (!key) {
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
        var isV1 = value.indexOf('enc:v1') === 0;
        var candidates = [];
        if (tenantId && keys[tenantId]) candidates.push(keys[tenantId]);
        if (currentTenantId && keys[currentTenantId] && candidates.indexOf(keys[currentTenantId]) < 0) {
            candidates.push(keys[currentTenantId]);
        }
        // 旧形式(v1)は保存先に結び付いていないため、対象テナント／現在のテナントの鍵でのみ読む。
        // 全鍵での試行は他テナントへ移し替えられた暗号文まで読めてしまうため行わない。
        if (!isV1) {
            Object.keys(keys).forEach(function (tid) {
                if (candidates.indexOf(keys[tid]) < 0) candidates.push(keys[tid]);
            });
        } else if (!v1Warned) {
            v1Warned = true;
            console.warn('FieldCrypto: 旧形式(v1)の暗号データを読み取りました。' +
                '対象を保存し直すと新形式(v2)へ移行します。');
        }
        if (!candidates.length) { if (isV1) noteV1Read(false); return value; }
        var isJson = value.indexOf('enc:v2j:') === 0 || value.indexOf('enc:v1j:') === 0;
        var isV2 = value.indexOf('enc:v2') === 0;
        var body = value.slice(value.indexOf(':', 4) + 1);
        var packed;
        try { packed = b64decode(body); } catch (e) { if (isV1) noteV1Read(false); return value; }
        var iv = packed.subarray(0, 12);
        var tag = packed.subarray(12, 28);
        var ct = packed.subarray(28);
        var aad = isV2 ? encoder.encode(path + '\n' + field) : new Uint8Array(0);
        for (var i = 0; i < candidates.length; i++) {
            try {
                var plain = gcmDecrypt(candidates[i], iv, ct, tag, isV2 ? aad : new Uint8Array(0));
                var text = decoder.decode(plain);
                if (isV1) noteV1Read(true);
                return isJson ? JSON.parse(text) : text;
            } catch (e) { }
        }
        if (isV1) noteV1Read(false);
        return value;
    }

    function transformDoc(path, data, mode) {
        expireCacheIfNeeded();
        dropKeysIfOwnerMismatch(null);
        if (!data || typeof data !== 'object') return data;
        var fields = fieldsForPath(path, mode);
        if (!fields) return data;
        if (mode === 'encrypt') {
            for (var dk in data) {
                var dot = dk.indexOf('.');
                if (dot > 0 && fields.indexOf(dk.slice(0, dot)) !== -1) {
                    var err3 = new Error('暗号化フィールドの部分更新はできません: ' + dk);
                    err3.code = 'field-crypto/dotted-update';
                    throw err3;
                }
            }
        }
        if (mode === 'encrypt' && 'tenantId' in data
                && data.tenantId !== null && data.tenantId !== undefined
                && !isValidTenantId(data.tenantId)) {
            // tenantId が壊れた文書を現在のテナントの鍵で暗号化すると所有者が読めなくなる。
            var err4 = new Error('所属テナントを確認できないため保存できません。再読み込みして、もう一度お試しください。');
            err4.code = 'field-crypto/bad-tenant';
            throw err4;
        }
        var tenantId = typeof data.tenantId === 'string' ? data.tenantId : currentTenantId;
        var pathParts = String(path).split('/');
        if (pathParts.length === 2 && pathParts[0] === 'tenants'
                && isValidTenantId(pathParts[1])) {
            // テナント文書自体には tenantId 項目が無く、文書IDがテナントID。
            // 現在のテナントの鍵で暗号化すると、そのテナントの管理者が読めなくなる。
            tenantId = pathParts[1];
        }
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
            if (typeof v === 'object' && v !== null && !Array.isArray(v) &&
                Object.prototype.toString.call(v) !== '[object Object]') continue;
            if (mode === 'encrypt' && isEncryptedValue(v)) {
                var probe = decryptValue(tenantId, path, f, v);
                if (isEncryptedValue(probe)) {
                    var err2 = new Error('暗号化データを読み取れないため保存できません。' +
                        '再ログインしてから、もう一度お試しください。');
                    err2.code = 'field-crypto/undecryptable';
                    throw err2;
                }
                // 旧形式(v1)は保存のたびに新形式(v2)へ移行する（対象テナントの鍵がある場合のみ）。
                if (v.indexOf('enc:v1') === 0 && tenantId && keys[tenantId]) {
                    var migrated = encryptValue(tenantId, path, f, probe);
                    if (!out) { out = {}; for (var k2 in data) out[k2] = data[k2]; }
                    out[f] = migrated;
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

    var v1Warned = false;
    // 旧形式(v1)読取の計数。値は記録せず件数のみ。ページ遷移をまたいで
    // 確認できるよう sessionStorage に保持する（タブを閉じると消える）。
    // 確認: FieldCrypto.v1ReadStats() -> { ok: 成功件数, failed: 失敗件数 }
    var V1_STATS_KEY = '_gb_v1_read_stats';
    var v1ReadCount = 0;
    var v1FailedCount = 0;
    try {
        var savedV1 = JSON.parse(sessionStorage.getItem(V1_STATS_KEY) || 'null');
        if (savedV1 && typeof savedV1 === 'object') {
            if (Number.isSafeInteger(savedV1.ok) && savedV1.ok >= 0) v1ReadCount = savedV1.ok;
            if (Number.isSafeInteger(savedV1.failed) && savedV1.failed >= 0) v1FailedCount = savedV1.failed;
        }
    } catch (e) { }
    function noteV1Read(ok) {
        if (ok) v1ReadCount++; else v1FailedCount++;
        try {
            sessionStorage.setItem(V1_STATS_KEY,
                JSON.stringify({ ok: v1ReadCount, failed: v1FailedCount }));
        } catch (e) { }
    }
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
            } catch (e) { }
        }
        return null;
    }

    window.FieldCrypto = {
        GAS_URL: GAS_URL,
        WORKER_URL: WORKER_URL,
        FALLBACK_URL: FALLBACK_URL,
        ENCRYPTED_FIELDS: ENCRYPTED_FIELDS,
        isEncryptedValue: isEncryptedValue,
        isLegacyV1Value: function (value) {
            return typeof value === 'string' && value.indexOf('enc:v1') === 0
                && isEncryptedValue(value);
        },
        v1ReadCount: function () { return v1ReadCount; },
        v1ReadStats: function () { return { ok: v1ReadCount, failed: v1FailedCount }; },
        ensureKey: ensureKey,
        ensureAllKeys: ensureAllKeys,
        createKey: createKey,
        newRequestId: newRequestId,
        capCacheExpiry: capCacheExpiry,
        setKey: setKey,
        clearKeys: clearKeys,
        bindUser: bindUser,
        hasKey: function (tenantId, uid) {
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
            // 形式が不正な値は現在のテナントとして受け付けない（誤暗号化防止）。
            if (tenantId && !isValidTenantId(tenantId)) return;
            currentTenantId = tenantId || null;
            persistCurrentTenant();
        },
        encryptDoc: function (path, data) { return transformDoc(path, data, 'encrypt'); },
        decryptDoc: function (path, data) { return transformDoc(path, data, 'decrypt'); },
        _gcmEncrypt: gcmEncrypt,
        _gcmDecrypt: gcmDecrypt,
        _encryptValue: encryptValue,
        _decryptValue: decryptValue
    };
})();
