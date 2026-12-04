// js/firebase-ready.js — Phase C ブートストラップ (クラシックスクリプト)
//
// js/firebase-init.js は ES モジュール化されたため、HTML パース完了後に
// 実行される。そのため、パース時点で auth / db / firebase を同期的に使う
// 従来コード (auth.onAuthStateChanged の登録など) は、初期化完了を待つ
// 必要がある。
//
// このスクリプトは Firebase 関連タグの中で最初に読み込み、
// window.__firebaseReady (Promise) と、その解決関数
// window.__resolveFirebaseReady / window.__rejectFirebaseReady を定義する。
// firebase-init.js (モジュール) がファサード (window.auth / window.db /
// window.firebase) を設置した直後に __firebaseReady を解決する。
//
// 使い方 (パース時点で Firebase を使うコードの先頭登録部分):
//   window.__firebaseReady.then(() => {
//       auth.onAuthStateChanged(user => { ... });
//   });
//
// 注意: このスクリプトは firebase-config.js より前に置くこと。
//       ページ側のクラシックスクリプトは、実行時点では __firebaseReady が
//       「存在する」ことだけを前提にしてよい (解決はモジュール側が行う)。
(function () {
    var resolveReady = null;
    var rejectReady = null;
    var ready = new Promise(function (resolve, reject) {
        resolveReady = resolve;
        rejectReady = reject;
    });
    // 誰も待っていないページで初期化が失敗しても、未処理の rejection で
    // コンソールを汚さないようにする (待っている側には通常どおり伝播する)。
    ready.catch(function () { /* handled by waiters / intentionally ignored here */ });
    window.__firebaseReady = ready;
    window.__resolveFirebaseReady = function (value) {
        if (resolveReady) resolveReady(value);
    };
    window.__rejectFirebaseReady = function (err) {
        if (rejectReady) rejectReady(err);
    };
})();
