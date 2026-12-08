// js/ai-crypto.js
//
// AI 利用のハイブリッド暗号化（エンベロープ暗号化）— 2026-12-06
//
// 目的: Gemini API キーを Firestore に平文で置かず、利用者ごとに
// 暗号化して共有する。サーバが存在しない（Spark プラン）ため、
// すべてブラウザ側の WebCrypto + IndexedDB で行う。
//
// 仕組み:
// - 利用者ごとに RSA-OAEP 2048 の鍵ペアをブラウザで生成する。
//   秘密鍵は抽出不可 (non-extractable) の CryptoKey として
//   この端末の IndexedDB にだけ保存する。サーバには送らない。
//   公開鍵は JWK として users/{uid}.publicKey に保存する。
// - Gemini キー本体は毎回ランダムな AES-256-GCM のデータ鍵 (DEK) で
//   暗号化し、DEK を各利用者の RSA 公開鍵でラップする。
//   private_config/ai に置くのは暗号文 (+iv) と wrappedKeys
//   {uid: ラップ済み DEK} のみ。平文キーは Firestore に書かない。
// - 利用者は自分の秘密鍵で DEK を開き、キーを復号して使う。
//   付与 = wrappedKeys に自分の分を追加、取り消し = その項目を削除。
//   秘密鍵が無い端末（新しい端末）では復号できない。
//
// 残存リスク（正直な注記）:
// - 平文キーは呼び出し時に認可された利用者のブラウザに届くため、
//   その利用者が決意すれば DevTools やネットワーク記録から抜き出せる。
//   本方式が守るのは「保存時の平文露出」と「利用者ごとの付与・取り消し」
//   であり、サーバ側プロキシの代わりにはならない。
//   真の対策はサーバ側プロキシ経由の呼び出しだが、現行アーキテクチャ
//   （サーバなし・Spark プラン）では対象外。
// - 秘密鍵は端末ごとに存在する。端末を変えると、その端末で鍵ペアを
//   作り直し、管理者に再付与してもらう必要がある。
// - キー・DEK・ラップ済みデータは決して console に出さない。
//
// エラー: 失敗時は code 付きの Error を投げる。
//   'unsupported'   このブラウザは WebCrypto/IndexedDB に対応していない
//   'no-keypair'    この端末に秘密鍵が無い（新規端末など）。再付与が必要
//   'not-granted'   このユーザーにラップ済み DEK が無い（未付与）
//   'decrypt-failed' 復号に失敗した（データ破損・鍵の不一致など）
//   'no-public-key' 対象ユーザーの公開鍵が users 文書に無い

const AICrypto = (function () {
    const DB_NAME = 'gakuboard-ai-keys';
    const STORE_NAME = 'keys';
    const RSA_PARAMS = { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };

    function makeError(code, message) {
        const e = new Error(message);
        e.code = code;
        return e;
    }

    function supported() {
        return !!(window.crypto && window.crypto.subtle && window.indexedDB);
    }

    // --- base64 変換（標準 base64。内容をログに出さないこと）---
    function bufToB64(buf) {
        const bytes = new Uint8Array(buf);
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
            s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return btoa(s);
    }
    function b64ToBuf(b64) {
        const s = atob(String(b64));
        const bytes = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
        return bytes.buffer;
    }
    function strToBuf(str) { return new TextEncoder().encode(str); }
    function bufToStr(buf) { return new TextDecoder().decode(buf); }

    // --- IndexedDB（秘密鍵の保管）---
    // 秘密鍵はユーザーごとに保管する。記録IDは `privateKey:<uid>`。
    // 旧形式では固定ID 'privateKey' を全ユーザーで共有していたため、
    // 同じブラウザーで2人目以降の ensureKeypair() が他人の鍵を見つけて
    // 何もせずに帰り、公開鍵が作られない不具合があった (2026-12-06 判明)。
    function recordId(uid) { return 'privateKey:' + uid; }
    function openDb() {
        return new Promise((resolve, reject) => {
            const req = window.indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => { req.result.createObjectStore(STORE_NAME); };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }
    function getRecord(id) {
        return openDb().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const req = tx.objectStore(STORE_NAME).get(id);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error);
        }));
    }
    function putRecord(id, key) {
        return openDb().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const req = tx.objectStore(STORE_NAME).put(key, id);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        }));
    }
    function deleteRecord(id) {
        return openDb().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const req = tx.objectStore(STORE_NAME).delete(id);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        }));
    }
    async function getPrivateKey(uid) {
        return getRecord(recordId(uid));
    }
    async function putPrivateKey(uid, key) {
        return putRecord(recordId(uid), key);
    }

    async function importPublicKey(jwk) {
        return window.crypto.subtle.importKey('jwk', jwk, RSA_PARAMS, true, ['wrapKey']);
    }

    // --- 鍵ペアの用意 ---
    // 秘密鍵が端末にあればそれを使う。無ければ新規生成し、公開鍵を
    // users/{uid}.publicKey に保存する。ただし users 文書に公開鍵が
    // 既にあるのに秘密鍵が無い場合（別端末で作った鍵）は、新しい鍵で
    // 上書きしない。既存のラップ済み DEK が無効になるため。
    // その場合は 'no-keypair' を投げ、管理者の再付与を促す。
    // 旧形式の固定記録ID。移行判定にだけ使う（新規の保管には使わない）。
    const LEGACY_RECORD_ID = 'privateKey';

    // 旧形式で保管された秘密鍵がこのユーザーのものか確かめて引き継ぐ。
    // 判定方法: Firestore の公開鍵で使い捨ての鍵をラップし、旧秘密鍵で
    // 開ければ本人のもの。別人のものなら触らない（孤立したまま残るが無害）。
    async function migrateLegacyKey(uid) {
        let legacy = null;
        try { legacy = await getRecord(LEGACY_RECORD_ID); } catch (e) { return null; }
        if (!legacy) return null;
        let publicJwk = null;
        try {
            const userDoc = await db.collection('users').doc(uid).get();
            if (userDoc.exists && userDoc.data()) publicJwk = userDoc.data().publicKey || null;
        } catch (e) { return null; }
        if (!publicJwk) return null;
        try {
            const pub = await importPublicKey(publicJwk);
            const probe = await window.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
            const wrapped = await window.crypto.subtle.wrapKey('raw', probe, pub, { name: 'RSA-OAEP' });
            await window.crypto.subtle.unwrapKey('raw', wrapped, legacy, { name: 'RSA-OAEP' }, { name: 'AES-GCM', length: 256 }, true, ['decrypt']);
            await putPrivateKey(uid, legacy);
            try { await deleteRecord(LEGACY_RECORD_ID); } catch (e) { /* 削除できなくても移行自体は完了 */ }
            return legacy;
        } catch (e) {
            return null;
        }
    }

    async function ensureKeypair(uid) {
        if (!supported()) {
            throw makeError('unsupported', 'このブラウザーはAI用の暗号化に対応していません。');
        }
        const existing = await getPrivateKey(uid);
        if (existing) {
            // 秘密鍵があっても、公開鍵が users/{uid} に未登録だと付与対象にならない。
            // 初回生成時に公開鍵の書き込みだけ失敗した (または後から消えた) 端末を
            // 回復できるよう登録状況を確認し、未登録なら下の新規生成に進んで
            // 登録し直す (秘密鍵から公開鍵は復元できないため作り直すしかない)。
            // 確認自体が失敗した場合は、鍵を壊さないよう現状維持で返す。
            let remotePublicKey;
            try {
                const userDoc = await db.collection('users').doc(uid).get();
                remotePublicKey = (userDoc.exists && userDoc.data()) ? (userDoc.data().publicKey || null) : null;
            } catch (e) { remotePublicKey = undefined; }
            if (remotePublicKey !== null) return { privateKey: existing, isNew: false };
        }

        // 旧形式の鍵がこのユーザーのものなら引き継ぐ（再付与を不要にする）。
        const migrated = await migrateLegacyKey(uid);
        if (migrated) return { privateKey: migrated, isNew: false };

        const userDoc = await db.collection('users').doc(uid).get();
        if (userDoc.exists && userDoc.data() && userDoc.data().publicKey) {
            throw makeError('no-keypair',
                'この端末にはAI用の秘密鍵がありません。別の端末で作成された鍵はこの端末では使えません。管理者にAI利用の再付与を依頼してください。');
        }

        const pair = await window.crypto.subtle.generateKey(RSA_PARAMS, false, ['wrapKey', 'unwrapKey']);
        const publicJwk = await window.crypto.subtle.exportKey('jwk', pair.publicKey);
        await putPrivateKey(uid, pair.privateKey);
        await db.collection('users').doc(uid).set({ publicKey: publicJwk }, { merge: true });
        return { privateKey: pair.privateKey, isNew: true, publicJwk: publicJwk };
    }

    // --- エンベロープ暗号化 ---
    async function wrapDek(dek, publicJwk) {
        const pub = await importPublicKey(publicJwk);
        const wrapped = await window.crypto.subtle.wrapKey('raw', dek, pub, { name: 'RSA-OAEP' });
        return bufToB64(wrapped);
    }
    async function unwrapDek(envelope, uid) {
        const priv = await getPrivateKey(uid);
        if (!priv) {
            throw makeError('no-keypair',
                'この端末にはAI用の秘密鍵がありません。管理者にAI利用の再付与を依頼してください。');
        }
        const wrapped = envelope && envelope.wrappedKeys && envelope.wrappedKeys[uid];
        if (!wrapped) {
            throw makeError('not-granted',
                'このユーザーにはAIの利用が付与されていません。スーパー管理者に付与を依頼してください。');
        }
        try {
            return await window.crypto.subtle.unwrapKey(
                'raw', b64ToBuf(wrapped), priv, { name: 'RSA-OAEP' },
                { name: 'AES-GCM', length: 256 }, true, ['decrypt']);
        } catch (e) {
            throw makeError('decrypt-failed', 'AIの鍵の復号に失敗しました。管理者に再付与を依頼してください。');
        }
    }

    // apiKey（平文）を暗号化し、publicJwks {uid: JWK} の各利用者向けに
    // DEK をラップしたエンベロープを作る。平文は返り値に含めない。
    async function createEnvelope(apiKey, publicJwks) {
        if (!supported()) {
            throw makeError('unsupported', 'このブラウザーはAI用の暗号化に対応していません。');
        }
        const dek = await window.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
        const iv = window.crypto.getRandomValues(new Uint8Array(12));
        const ciphertext = await window.crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: iv }, dek, strToBuf(apiKey));
        const wrappedKeys = {};
        const uids = Object.keys(publicJwks || {});
        for (const uid of uids) {
            const jwk = publicJwks[uid];
            if (!jwk) continue;
            wrappedKeys[uid] = await wrapDek(dek, jwk);
        }
        return {
            version: 1,
            alg: 'RSA-OAEP-2048+AES-256-GCM',
            iv: bufToB64(iv.buffer),
            ciphertext: bufToB64(ciphertext),
            wrappedKeys: wrappedKeys
        };
    }

    // エンベロープから Gemini キー（平文）を取り出す。呼び出しスコープ内でのみ保持すること。
    async function decryptApiKey(envelope, uid) {
        if (!envelope || !envelope.ciphertext || !envelope.iv) {
            throw makeError('decrypt-failed', 'AIの鍵の保存形式が不正です。管理者に再設定を依頼してください。');
        }
        const dek = await unwrapDek(envelope, uid);
        try {
            const plain = await window.crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: new Uint8Array(b64ToBuf(envelope.iv)) },
                dek, b64ToBuf(envelope.ciphertext));
            return bufToStr(plain);
        } catch (e) {
            throw makeError('decrypt-failed', 'AIの鍵の復号に失敗しました。管理者に再付与を依頼してください。');
        }
    }

    return {
        supported: supported,
        ensureKeypair: ensureKeypair,
        createEnvelope: createEnvelope,
        decryptApiKey: decryptApiKey,
        unwrapDek: unwrapDek,
        wrapDek: wrapDek
    };
})();
