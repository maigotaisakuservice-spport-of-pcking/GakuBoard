// js/firebase-init.js — Phase C (モダナイゼーション, 2026-12-04)
//
// Firebase MODULAR SDK (pinned 10.12.2) を読み込み、従来の compat
// (名前空間) API と同じ形のファサードを window.auth / window.db /
// window.firebase として公開するモジュール。
// 既存のクラシックスクリプト (js/auth.js など) は一切変更していない。
//
// 前提: js/firebase-config.js (クラシックスクリプト) が先に読み込まれ、
// グローバル firebaseConfig が定義されていること。あわせて
// js/firebase-ready.js (クラシックスクリプト) が最初に読み込まれ、
// window.__firebaseReady と解決関数が定義されていること。
// モジュールスクリプトは defer 相当 (HTML パース後に実行される) のため、
// パース時点で auth / db / firebase を同期的に使うコードは
// window.__firebaseReady.then(...) の中から使うこと。このモジュールは
// ファサード設置直後に __firebaseReady を解決する (失敗時は reject)。
// 全ページ移行済み: 登録系の入口は各ページ / 各 JS でラップされている。
//
// 永続化: 旧 enablePersistence() 相当として initializeFirestore に
// persistentLocalCache (single-tab manager) を指定する。失敗した場合は
// 通常の getFirestore にフォールバックする (旧実装も失敗時は警告のみ)。
//
// 再試行 (2026-12-06) での追加:
// - limitToLast: B3 修正 (js/gakutalk.js) で .limitToLast(100) を使うため追加。
// - User.delete: js/auth.js が user.delete() を使うため、modular の
//   deleteUser() を Proxy 経由で公開 (wrapUser 内で 'delete' を差し替え)。
// それ以外は 2026-12-04 のファサード (8bf3afb) と同一。

import { initializeApp, getApps, getApp, deleteApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
    getAuth,
    setPersistence as modSetPersistence,
    browserSessionPersistence,
    onAuthStateChanged as modOnAuthStateChanged,
    signInWithEmailAndPassword as modSignInWithEmailAndPassword,
    createUserWithEmailAndPassword as modCreateUserWithEmailAndPassword,
    signOut as modSignOut,
    sendPasswordResetEmail as modSendPasswordResetEmail,
    sendEmailVerification as modSendEmailVerification,
    signInWithPopup as modSignInWithPopup,
    updateProfile as modUpdateProfile,
    updatePassword as modUpdatePassword,
    reauthenticateWithCredential as modReauthenticateWithCredential,
    deleteUser as modDeleteUser,
    EmailAuthProvider,
    GoogleAuthProvider,
    OAuthProvider
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
    initializeFirestore,
    getFirestore,
    persistentLocalCache,
    persistentSingleTabManager,
    collection as modCollection,
    doc as modDoc,
    addDoc,
    getDoc,
    getDocs,
    getCountFromServer,
    setDoc,
    updateDoc,
    deleteDoc,
    query as modQuery,
    where as modWhere,
    orderBy as modOrderBy,
    limit as modLimit,
    limitToLast as modLimitToLast,
    onSnapshot as modOnSnapshot,
    writeBatch as modWriteBatch,
    runTransaction as modRunTransaction,
    serverTimestamp,
    Timestamp,
    increment,
    arrayUnion,
    arrayRemove,
    deleteField,
    documentId,
    terminate as modTerminate,
    clearIndexedDbPersistence
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

// ---------------------------------------------------------------
// FieldValue / FieldPath (compat 形 → modular センチネルをそのまま返す)
// ---------------------------------------------------------------
const facadeFieldValue = {
    serverTimestamp: () => serverTimestamp(),
    increment: (n) => increment(n),
    arrayUnion: (...elements) => arrayUnion(...elements),
    arrayRemove: (...elements) => arrayRemove(...elements),
    delete: () => deleteField()
};
const facadeFieldPath = {
    documentId: () => documentId()
};

// ---------------------------------------------------------------
// Snapshot ファサード
// compat: doc.exists は真偽値プロパティ / modular: exists() メソッド。
// ここではプロパティとして公開する。
// ---------------------------------------------------------------
// 個人情報フィールド暗号化 (js/field-crypto.js)。未読込ページでは素通し。
function fcEncrypt(path, data) {
    // field-crypto 未読込で平文書き込みに落ちないよう fail-closed。
    if (typeof window === 'undefined' || !window.FieldCrypto) {
        var err = new Error('暗号化モジュールを読み込めないため保存できません。再読み込みしてください。');
        err.code = 'field-crypto/module-missing';
        throw err;
    }
    return window.FieldCrypto.encryptDoc(path, data);
}
function fcDecrypt(path, data) {
    return (typeof window !== 'undefined' && window.FieldCrypto)
        ? window.FieldCrypto.decryptDoc(path, data) : data;
}

function wrapDocSnapshot(modSnap, dbFacade) {
    if (!modSnap) return modSnap;
    return {
        id: modSnap.id,
        exists: modSnap.exists(),
        ref: wrapDocRef(modSnap.ref, dbFacade),
        metadata: modSnap.metadata,
        data: (options) => fcDecrypt(modSnap.ref.path, modSnap.data(options)),
        get: (fieldPath) => { const d = fcDecrypt(modSnap.ref.path, modSnap.data()); return d ? d[fieldPath] : modSnap.get(fieldPath); }
    };
}

function wrapQuerySnapshot(modSnap, dbFacade) {
    if (!modSnap) return modSnap;
    const docs = modSnap.docs.map((d) => wrapDocSnapshot(d, dbFacade));
    return {
        docs,
        empty: modSnap.empty,
        size: modSnap.size,
        metadata: modSnap.metadata,
        query: wrapQuery(modSnap.query, dbFacade),
        forEach: (callback) => { docs.forEach(callback); },
        docChanges: () => modSnap.docChanges().map((c) => ({
            type: c.type,
            doc: wrapDocSnapshot(c.doc, dbFacade),
            oldIndex: c.oldIndex,
            newIndex: c.newIndex
        }))
    };
}

// onSnapshot の引数正規化: (next, error) / (observer) / (options, next, error)
function normalizeSnapshotArgs(args) {
    let options = {};
    let next = null;
    let error = null;
    for (const a of args) {
        if (typeof a === 'function') {
            if (!next) next = a; else error = a;
        } else if (a && typeof a === 'object') {
            if (typeof a.next === 'function' || typeof a.error === 'function') {
                next = a.next || next;
                error = a.error || error;
            } else {
                options = a;
            }
        }
    }
    return { options, next, error };
}

// ---------------------------------------------------------------
// Query / CollectionReference ファサード
// ---------------------------------------------------------------
function wrapQuery(modRef, dbFacade) {
    if (!modRef) return modRef;
    const facade = {
        _mod: modRef,
        _db: dbFacade,
        where: (fieldPath, opStr, value) =>
            wrapQuery(modQuery(modRef, modWhere(fieldPath, opStr, value)), dbFacade),
        orderBy: (fieldPath, directionStr) =>
            wrapQuery(modQuery(modRef, modOrderBy(fieldPath, directionStr)), dbFacade),
        limit: (n) =>
            wrapQuery(modQuery(modRef, modLimit(n)), dbFacade),
        // B3 (2026-12-05): js/gakutalk.js が .limitToLast(100) を使う。
        // modular の limitToLast は orderBy と併用する (呼び出し側は併用済み)。
        limitToLast: (n) =>
            wrapQuery(modQuery(modRef, modLimitToLast(n)), dbFacade),
        get: (options) =>
            getDocs(modRef).then((snap) => wrapQuerySnapshot(snap, dbFacade)),
        // compat の query.count().get() 相当 (件数集計。文書本体は取得しない)。
        // ダッシュボードの件数表示で最大100件の文書取得を避けるために使う。
        count: () => ({
            get: () => getCountFromServer(modRef).then((snap) => ({
                data: () => snap.data()
            }))
        }),
        onSnapshot: (...args) => {
            const { options, next, error } = normalizeSnapshotArgs(args);
            const observer = {
                next: (snap) => { if (next) next(wrapQuerySnapshot(snap, dbFacade)); },
                error: (err) => { if (error) error(err); }
            };
            return Object.keys(options).length
                ? modOnSnapshot(modRef, options, observer)
                : modOnSnapshot(modRef, observer);
        }
    };
    return facade;
}

function wrapCollectionRef(modRef, dbFacade) {
    if (!modRef) return modRef;
    const facade = wrapQuery(modRef, dbFacade);
    facade.id = modRef.id;
    facade.path = modRef.path;
    facade.parent = modRef.parent ? wrapDocRef(modRef.parent, dbFacade) : null;
    facade.doc = (id) =>
        wrapDocRef(id === undefined ? modDoc(modRef) : modDoc(modRef, id), dbFacade);
    facade.add = (data) => {
        // 暗号化 AAD に文書パスを使うため ID を先に決めて set する。
        // 鍵なし fail-closed の例外は同期 throw でなく rejected Promise にする
        // (呼び出し側の await / .catch で通常の保存失敗として扱えるように)。
        const ref = modDoc(modRef);
        let encrypted;
        try { encrypted = fcEncrypt(ref.path, data); }
        catch (e) { return Promise.reject(e); }
        return setDoc(ref, encrypted).then(() => wrapDocRef(ref, dbFacade));
    };
    return facade;
}

// ---------------------------------------------------------------
// DocumentReference ファサード
// ---------------------------------------------------------------
function wrapDocRef(modRef, dbFacade) {
    if (!modRef) return modRef;
    return {
        _mod: modRef,
        _db: dbFacade,
        id: modRef.id,
        path: modRef.path,
        parent: modRef.parent ? wrapCollectionRef(modRef.parent, dbFacade) : null,
        collection: (name) => wrapCollectionRef(modCollection(modRef, name), dbFacade),
        get: (options) =>
            getDoc(modRef).then((snap) => wrapDocSnapshot(snap, dbFacade)),
        set: (data, options) => {
            let encrypted;
            try { encrypted = fcEncrypt(modRef.path, data); }
            catch (e) { return Promise.reject(e); }
            return options ? setDoc(modRef, encrypted, options) : setDoc(modRef, encrypted);
        },
        update: (data) => {
            let encrypted;
            try { encrypted = fcEncrypt(modRef.path, data); }
            catch (e) { return Promise.reject(e); }
            return updateDoc(modRef, encrypted);
        },
        delete: () => deleteDoc(modRef),
        onSnapshot: (...args) => {
            const { options, next, error } = normalizeSnapshotArgs(args);
            const observer = {
                next: (snap) => { if (next) next(wrapDocSnapshot(snap, dbFacade)); },
                error: (err) => { if (error) error(err); }
            };
            return Object.keys(options).length
                ? modOnSnapshot(modRef, options, observer)
                : modOnSnapshot(modRef, observer);
        }
    };
}

// ---------------------------------------------------------------
// WriteBatch / Transaction ファサード
// ---------------------------------------------------------------
function wrapBatch(modDb, dbFacade) {
    const batch = modWriteBatch(modDb);
    const facade = {
        set: (docRefFacade, data, options) => {
            if (options) batch.set(docRefFacade._mod, fcEncrypt(docRefFacade.path, data), options);
            else batch.set(docRefFacade._mod, fcEncrypt(docRefFacade.path, data));
            return facade;
        },
        update: (docRefFacade, data) => {
            batch.update(docRefFacade._mod, fcEncrypt(docRefFacade.path, data));
            return facade;
        },
        delete: (docRefFacade) => {
            batch.delete(docRefFacade._mod);
            return facade;
        },
        commit: () => batch.commit()
    };
    return facade;
}

function wrapTransaction(modTx, dbFacade) {
    return {
        get: (docRefFacade) =>
            modTx.get(docRefFacade._mod).then((snap) => wrapDocSnapshot(snap, dbFacade)),
        set: (docRefFacade, data, options) => {
            if (options) modTx.set(docRefFacade._mod, fcEncrypt(docRefFacade.path, data), options);
            else modTx.set(docRefFacade._mod, fcEncrypt(docRefFacade.path, data));
        },
        update: (docRefFacade, data) => { modTx.update(docRefFacade._mod, fcEncrypt(docRefFacade.path, data)); },
        delete: (docRefFacade) => { modTx.delete(docRefFacade._mod); }
    };
}

// ---------------------------------------------------------------
// Firestore (db) ファサード
// ---------------------------------------------------------------
function makeDbFacade(modDb) {
    const facade = {
        _mod: modDb,
        collection: (name) => wrapCollectionRef(modCollection(modDb, name), facade),
        doc: (path) => wrapDocRef(modDoc(modDb, path), facade),
        batch: () => wrapBatch(modDb, facade),
        runTransaction: (updateFunction) =>
            modRunTransaction(modDb, (modTx) => updateFunction(wrapTransaction(modTx, facade))),
        terminate: () => modTerminate(modDb),
        clearPersistence: () => clearIndexedDbPersistence(modDb),
        // 旧 compat の enablePersistence() 互換: 永続化は初期化時に設定済み。
        // 呼び出し側が .catch() しても壊れないよう解決済み Promise を返す。
        enablePersistence: () => Promise.resolve()
    };
    return facade;
}

// ---------------------------------------------------------------
// Auth ファサード
// modular の User には updateProfile / delete メソッドが無い (独立関数) ため、
// Proxy でその2つだけを差し替え、他は実ユーザーへ委譲する。
// ---------------------------------------------------------------
function wrapUser(modUser) {
    if (!modUser) return modUser;
    if (modUser.__gakuboardFacadeWrapped) return modUser;
    return new Proxy(modUser, {
        get(target, prop) {
            if (prop === '__gakuboardFacadeWrapped') return true;
            if (prop === 'updateProfile') {
                return (profile) => modUpdateProfile(target, profile);
            }
            // modular SDK の User には delete() メソッドが無い (deleteUser(user) 関数)。
            // js/auth.js が user.delete() を使うため、ここで差し替える。
            if (prop === 'delete') {
                return () => modDeleteUser(target);
            }
            // modular SDK では sendEmailVerification(user) 独立関数のため差し替える
            // (招待登録のメール確認フロー、js/auth.js が user.sendEmailVerification() を使う)。
            // 管理者設定パスワードの初回変更 (js/admin-password.js) 用。
            if (prop === 'updatePassword') {
                return (newPassword) => modUpdatePassword(target, newPassword);
            }
            if (prop === 'reauthenticateWithCredential') {
                return (credential) =>
                    modReauthenticateWithCredential(target, credential);
            }
            if (prop === 'sendEmailVerification') {
                return (actionCodeSettings) => modSendEmailVerification(target, actionCodeSettings);
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
}

function wrapCredential(modCredential) {
    if (!modCredential) return modCredential;
    return {
        user: wrapUser(modCredential.user),
        providerId: modCredential.providerId,
        operationType: modCredential.operationType
    };
}

function makeAuthFacade(modAuth) {
    const facade = {
        _mod: modAuth,
        get currentUser() { return wrapUser(modAuth.currentUser); },
        onAuthStateChanged: (callback) =>
            modOnAuthStateChanged(modAuth, (user) => callback(wrapUser(user))),
        signInWithEmailAndPassword: (email, password) =>
            modSignInWithEmailAndPassword(modAuth, email, password).then(wrapCredential),
        createUserWithEmailAndPassword: (email, password) =>
            modCreateUserWithEmailAndPassword(modAuth, email, password).then(wrapCredential),
        signInWithPopup: (provider) =>
            modSignInWithPopup(modAuth, provider).then(wrapCredential),
        signOut: () => modSignOut(modAuth),
        sendPasswordResetEmail: (email, actionCodeSettings) =>
            modSendPasswordResetEmail(modAuth, email, actionCodeSettings)
    };
    return facade;
}

// ---------------------------------------------------------------
// App ファサード (firebase.initializeApp / secondaryApp 用)
// admin-utils.js が secondaryApp.auth() と secondaryApp.delete() を使う。
// ---------------------------------------------------------------
function makeAppFacade(modApp) {
    let authFacade = null;
    let dbFacade = null;
    return {
        _mod: modApp,
        name: modApp.name,
        options: modApp.options,
        auth: () => {
            if (!authFacade) authFacade = makeAuthFacade(getAuth(modApp));
            return authFacade;
        },
        firestore: () => {
            if (!dbFacade) dbFacade = makeDbFacade(getFirestore(modApp));
            return dbFacade;
        },
        delete: () => deleteApp(modApp)
    };
}

// ---------------------------------------------------------------
// 初期化
// ---------------------------------------------------------------
if (typeof firebaseConfig === 'undefined') {
    console.error('Firebase config not loaded (js/firebase-config.js must be loaded before js/firebase-init.js).');
    if (typeof window.__rejectFirebaseReady === 'function') {
        window.__rejectFirebaseReady(new Error('Firebase config not loaded'));
    }
} else {
    const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
    const appFacade = makeAppFacade(app);

    // Firestore は永続ローカルキャッシュ付きで初期化する (旧 enablePersistence 相当)。
    let modDb;
    try {
        modDb = initializeFirestore(app, {
            localCache: persistentLocalCache({ tabManager: persistentSingleTabManager() })
        });
    } catch (err) {
        console.warn('Firestore persistent cache unavailable, falling back to memory cache:', err);
        modDb = getFirestore(app);
    }
    const dbFacade = makeDbFacade(modDb);
    // App ファサード側の firestore() も同じインスタンスを返すよう差し替える
    appFacade.firestore = () => dbFacade;

    const modAuth = getAuth(app);
    // 共有端末対策 (2026-12-26): タブ/ブラウザを閉じたらログアウト。
    // 既定の LOCAL 永続化だとログアウト忘れで次の利用者が前任者として入れた。
    // 設定完了前にログイン操作が走らないよう ready 解決を待たせる。
    window.__authPersistenceReady = modSetPersistence(modAuth, browserSessionPersistence)
        .catch(function (err) { console.warn('session persistence failed:', err); });
    const authFacade = makeAuthFacade(modAuth);
    appFacade.auth = () => authFacade;

    const firestoreNamespace = (appArg) =>
        (appArg && appArg._mod ? makeDbFacade(getFirestore(appArg._mod)) : dbFacade);
    firestoreNamespace.FieldValue = facadeFieldValue;
    firestoreNamespace.FieldPath = facadeFieldPath;
    // compat の firebase.firestore.Timestamp (招待の expiresAt 等で使う)。
    // これが無いと Timestamp.fromMillis が TypeError になり、招待作成が
    // 無言で失敗していた (2026-12-20 操作検証)。
    firestoreNamespace.Timestamp = Timestamp;

    const authNamespace = (appArg) =>
        (appArg && appArg._mod ? makeAuthFacade(getAuth(appArg._mod)) : authFacade);
    authNamespace.EmailAuthProvider = EmailAuthProvider;
    authNamespace.GoogleAuthProvider = GoogleAuthProvider;
    authNamespace.OAuthProvider = OAuthProvider;

    window.db = dbFacade;
    window.auth = authFacade;
    window.firebase = {
        get apps() { return getApps().map(makeAppFacade); },
        initializeApp: (config, name) =>
            makeAppFacade(name ? initializeApp(config, name) : initializeApp(config)),
        app: (name) => makeAppFacade(name ? getApp(name) : getApp()),
        auth: authNamespace,
        firestore: firestoreNamespace
    };

    console.log('Firebase initialized (modular SDK 10.12.2, compat-shaped facade).');

    // パース時点で登録を待っているコード (window.__firebaseReady.then) を解放する。
    if (typeof window.__resolveFirebaseReady === 'function') {
        Promise.resolve(window.__authPersistenceReady).then(function () {
            window.__resolveFirebaseReady(window.firebase);
        });
    }
}
