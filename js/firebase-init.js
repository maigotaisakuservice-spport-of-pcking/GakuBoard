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

function fcEncrypt(path, data) {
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
        // 復号前の生データ。平文のまま残った項目の移行判定にのみ使う。
        _rawData: (options) => modSnap.data(options),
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
        limitToLast: (n) =>
            wrapQuery(modQuery(modRef, modLimitToLast(n)), dbFacade),
        get: (options) =>
            getDocs(modRef).then((snap) => wrapQuerySnapshot(snap, dbFacade)),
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
        const ref = modDoc(modRef);
        let encrypted;
        try { encrypted = fcEncrypt(ref.path, data); }
        catch (e) { return Promise.reject(e); }
        return setDoc(ref, encrypted).then(() => wrapDocRef(ref, dbFacade));
    };
    return facade;
}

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
        enablePersistence: () => Promise.resolve()
    };
    return facade;
}

function wrapUser(modUser) {
    if (!modUser) return modUser;
    if (modUser.__gakuboardFacadeWrapped) return modUser;
    return new Proxy(modUser, {
        get(target, prop) {
            if (prop === '__gakuboardFacadeWrapped') return true;
            if (prop === 'updateProfile') {
                return (profile) => modUpdateProfile(target, profile);
            }
            if (prop === 'delete') {
                return () => modDeleteUser(target);
            }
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

if (typeof firebaseConfig === 'undefined') {
    console.error('Firebase config not loaded (js/firebase-config.js must be loaded before js/firebase-init.js).');
    if (typeof window.__rejectFirebaseReady === 'function') {
        window.__rejectFirebaseReady(new Error('Firebase config not loaded'));
    }
} else {
    const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
    const appFacade = makeAppFacade(app);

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
    appFacade.firestore = () => dbFacade;

    const modAuth = getAuth(app);
    window.__authPersistenceReady = modSetPersistence(modAuth, browserSessionPersistence)
        .catch(function (err) { console.warn('session persistence failed:', err); });
    const authFacade = makeAuthFacade(modAuth);
    appFacade.auth = () => authFacade;

    const firestoreNamespace = (appArg) =>
        (appArg && appArg._mod ? makeDbFacade(getFirestore(appArg._mod)) : dbFacade);
    firestoreNamespace.FieldValue = facadeFieldValue;
    firestoreNamespace.FieldPath = facadeFieldPath;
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

    if (typeof window.__resolveFirebaseReady === 'function') {
        Promise.resolve(window.__authPersistenceReady).then(function () {
            window.__resolveFirebaseReady(window.firebase);
        });
    }
}
