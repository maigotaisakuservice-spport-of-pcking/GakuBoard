// js/firebase-ready.js — HARDENED proposal (Phase C retry, 2026-12-06)
//
// 2026-12-04 の Phase C 差し戻しの原因は、オフライン再現の結果、
// ファサード本体のコード不良ではなかった（REPORT.md 参照）。
// ただし失敗モードが「__firebaseReady が永遠に解決せず、全ページが
// 読み込み中のまま無言で固まる」だったことは確実であり、本ファイルは
// その失敗モード自体を潰すための強化版である。
//
// 変更点（従来の firebase-ready.js との差分）:
//   1. タイムアウト監視: モジュール (js/firebase-init.js) が規定時間内に
//      解決も拒否もしなかった場合、Promise を reject し、画面全体に
//      「初期化に失敗しました」+ [再読み込み] ボタンのオーバーレイを出す。
//      これにより、モジュール読み込み失敗・CDN 到達不能・デプロイ反映遅延
//      など原因を問わず、無言のハングは起きなくなる。
//   2. 状態の可視化: window.__firebaseReadyState ('pending' | 'resolved'
//      | 'rejected' | 'timeout') を置き、検証時に console から確認できる。
//   3. モジュール読み込みエラーの即時検出: ページ側は module script タグに
//      onerror="window.__firebaseReadyLoadError && window.__firebaseReadyLoadError(event)"
//      を付けること（下の注を参照）。このフックも同じオーバーレイ＋reject
//      に繋げる。タグに onerror を付けられない場合はタイムアウトが拾う。
//
// 注意:
//   - 既存の待ち側 (window.__firebaseReady.then(...)) の書き方は変えない。
//     成功時の解決値は従来どおり window.firebase。
//   - タイムアウト既定値は 15000ms。低速回線でもモジュール3本の読み込みに
//     十分な余裕を持たせている。window.__FIREBASE_READY_TIMEOUT_MS で
//     上書きできる（検証時に短くして動作確認すること）。
//   - このファイル自体はクラシックスクリプトのまま（モジュール化しない）。
(function () {
    var TIMEOUT_MS = (typeof window !== 'undefined' && window.__FIREBASE_READY_TIMEOUT_MS) || 15000;

    var resolveReady = null;
    var rejectReady = null;
    var settled = false;
    var ready = new Promise(function (resolve, reject) {
        resolveReady = resolve;
        rejectReady = reject;
    });
    // 誰も待っていないページで初期化が失敗しても、未処理の rejection で
    // コンソールを汚さないようにする (待っている側には通常どおり伝播する)。
    ready.catch(function () { /* handled by waiters / intentionally ignored here */ });

    window.__firebaseReady = ready;
    window.__firebaseReadyState = 'pending';

    function showFatalOverlay(message) {
        try {
            if (!document.body) {
                // <head> で実行された場合: body ができるまで待つ。
                document.addEventListener('DOMContentLoaded', function () { showFatalOverlay(message); });
                return;
            }
            if (document.getElementById('gb-firebase-fatal')) return;
            var div = document.createElement('div');
            div.id = 'gb-firebase-fatal';
            div.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.96);padding:24px;box-sizing:border-box;';
            div.innerHTML = '<div style="max-width:420px;text-align:center;font-family:sans-serif;color:#111;">'
                + '<p style="font-size:18px;font-weight:700;margin:0 0 8px;">初期化に失敗しました</p>'
                + '<p style="font-size:14px;line-height:1.7;margin:0 0 16px;">' + message + '</p>'
                + '<button onclick="location.reload()" style="font-size:15px;padding:10px 22px;border:0;border-radius:8px;background:#2563eb;color:#fff;cursor:pointer;">再読み込みする</button>'
                + '</div>';
            // メッセージは固定文言のみで、エラーオブジェクトの生文字列は入れない
            // （URL 等が混ざるのを防ぐ）。
            document.body.appendChild(div);
        } catch (e) { /* オーバーレイが出せなくても reject 自体は行う */ }
    }

    function fail(err, state) {
        if (settled) return;
        settled = true;
        window.__firebaseReadyState = state || 'rejected';
        showFatalOverlay('Firebase の読み込みに失敗しました。通信環境を確認して、再読み込みしてください。');
        if (rejectReady) rejectReady(err);
    }

    window.__resolveFirebaseReady = function (value) {
        if (settled) return;
        settled = true;
        window.__firebaseReadyState = 'resolved';
        if (resolveReady) resolveReady(value);
    };
    window.__rejectFirebaseReady = function (err) {
        fail(err instanceof Error ? err : new Error(String(err)), 'rejected');
    };
    // module script タグの onerror から呼ぶフック（任意。無ければタイムアウトが拾う）。
    window.__firebaseReadyLoadError = function () {
        fail(new Error('Firebase module script failed to load'), 'rejected');
    };

    setTimeout(function () {
        if (!settled) {
            fail(new Error('Firebase init timed out after ' + TIMEOUT_MS + 'ms'), 'timeout');
        }
    }, TIMEOUT_MS);
})();
