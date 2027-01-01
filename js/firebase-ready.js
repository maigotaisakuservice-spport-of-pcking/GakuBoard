(function () {
    var TIMEOUT_MS = (typeof window !== 'undefined' && window.__FIREBASE_READY_TIMEOUT_MS) || 15000;

    var resolveReady = null;
    var rejectReady = null;
    var settled = false;
    var ready = new Promise(function (resolve, reject) {
        resolveReady = resolve;
        rejectReady = reject;
    });
    ready.catch(function () { });

    window.__firebaseReady = ready;
    window.__firebaseReadyState = 'pending';

    function showFatalOverlay(message) {
        try {
            if (!document.body) {
                document.addEventListener('DOMContentLoaded', function () { showFatalOverlay(message); });
                return;
            }
            if (document.getElementById('gb-firebase-fatal')) return;
            var div = document.createElement('div');
            div.id = 'gb-firebase-fatal';
            div.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.96);padding:24px;box-sizing:border-box;';
            var inner = document.createElement('div');
            inner.style.cssText = 'max-width:420px;text-align:center;font-family:sans-serif;color:#111;';
            var heading = document.createElement('p');
            heading.style.cssText = 'font-size:18px;font-weight:700;margin:0 0 8px;';
            heading.textContent = '初期化に失敗しました';
            var bodyText = document.createElement('p');
            bodyText.style.cssText = 'font-size:14px;line-height:1.7;margin:0 0 16px;';
            bodyText.textContent = message;
            var reloadBtn = document.createElement('button');
            reloadBtn.type = 'button';
            reloadBtn.style.cssText = 'font-size:15px;padding:10px 22px;border:0;border-radius:8px;background:#2563eb;color:#fff;cursor:pointer;';
            reloadBtn.textContent = '再読み込みする';
            reloadBtn.addEventListener('click', function () { location.reload(); });
            inner.appendChild(heading);
            inner.appendChild(bodyText);
            inner.appendChild(reloadBtn);
            div.appendChild(inner);
            document.body.appendChild(div);
        } catch (e) { }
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
    window.__firebaseReadyLoadError = function () {
        fail(new Error('Firebase module script failed to load'), 'rejected');
    };
    // firebase-init の読み込み失敗を拾う（CSP script-src-attr 'none' のため属性では書けない）。
    // このファイルは firebase-init より前に読み込まれる前提。リソースの error は
    // バブルしないため、キャプチャ段階で受ける。
    if (typeof document !== 'undefined') {
        document.addEventListener('error', function (e) {
            var t = e && e.target;
            if (t && t.tagName === 'SCRIPT' && typeof t.src === 'string'
                && t.src.indexOf('/js/firebase-init.js') !== -1) {
                window.__firebaseReadyLoadError(e);
            }
        }, true);
    }

    setTimeout(function () {
        if (!settled) {
            fail(new Error('Firebase init timed out after ' + TIMEOUT_MS + 'ms'), 'timeout');
        }
    }, TIMEOUT_MS);
})();
