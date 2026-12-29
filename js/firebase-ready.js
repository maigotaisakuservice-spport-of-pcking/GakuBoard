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
            div.innerHTML = '<div style="max-width:420px;text-align:center;font-family:sans-serif;color:#111;">'
                + '<p style="font-size:18px;font-weight:700;margin:0 0 8px;">初期化に失敗しました</p>'
                + '<p style="font-size:14px;line-height:1.7;margin:0 0 16px;">' + message + '</p>'
                + '<button onclick="location.reload()" style="font-size:15px;padding:10px 22px;border:0;border-radius:8px;background:#2563eb;color:#fff;cursor:pointer;">再読み込みする</button>'
                + '</div>';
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

    setTimeout(function () {
        if (!settled) {
            fail(new Error('Firebase init timed out after ' + TIMEOUT_MS + 'ms'), 'timeout');
        }
    }, TIMEOUT_MS);
})();
