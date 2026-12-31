(function () {
    'use strict';
    var LIMIT = 5;
    var counts = {};
    function load(service) {
        if (counts[service] != null) return counts[service];
        var n = 0;
        try { n = parseInt(sessionStorage.getItem('_gb_wf_' + service) || '0', 10) || 0; } catch (e) { }
        counts[service] = n;
        return n;
    }
    function save(service, n) {
        counts[service] = n;
        try { sessionStorage.setItem('_gb_wf_' + service, String(n)); } catch (e) { }
    }
    function timedFetch(url, opts, timeoutMs) {
        var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        var timedOut = false;
        var timer = controller ? setTimeout(function () { timedOut = true; controller.abort(); }, timeoutMs || 20000) : null;
        var o = {};
        Object.keys(opts || {}).forEach(function (k) { o[k] = opts[k]; });
        if (controller) o.signal = controller.signal;
        return fetch(url, o).then(function (res) {
            if (timer) clearTimeout(timer);
            return res;
        }, function (e) {
            if (timer) clearTimeout(timer);
            if (timedOut) e.isTimeout = true;
            throw e;
        });
    }
    function gbWorkerFetch(service, workerUrl, gasUrl, opts, timeoutMs) {
        if (!gasUrl || load(service) >= LIMIT) {
            return timedFetch(load(service) >= LIMIT && gasUrl ? gasUrl : workerUrl, opts, timeoutMs);
        }
        return timedFetch(workerUrl, opts, timeoutMs).then(function (res) {
            save(service, 0);
            return res;
        }, function (e) {
            if (!e || !e.isTimeout) throw e;
            var n = load(service) + 1;
            save(service, n);
            if (n >= LIMIT) return timedFetch(gasUrl, opts, timeoutMs);
            throw e;
        });
    }
    window.GBWorkerFetch = gbWorkerFetch;
    window.GBWorkerFetchReset = function (service) { save(service, 0); };
})();
