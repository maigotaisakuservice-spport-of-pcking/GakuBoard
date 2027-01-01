(function () {
    'use strict';
    var LIMIT = 5;
    var GAS_MODE_MS = 10 * 60 * 1000;
    var counts = {};
    function load(service) {
        if (counts[service] != null) return counts[service];
        var state = { n: 0, since: 0 };
        try {
            var raw = sessionStorage.getItem('_gb_wf_' + service) || '';
            var parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
                state.n = parseInt(parsed.n, 10) || 0;
                state.since = parseInt(parsed.since, 10) || 0;
            }
            // Legacy plain-number values carry no timestamp; treat them as
            // expired so a stuck session probes the Worker again instead of
            // staying on the fallback permanently.
        } catch (e) { }
        counts[service] = state;
        return state;
    }
    function save(service, state) {
        counts[service] = state;
        try {
            sessionStorage.setItem('_gb_wf_' + service, JSON.stringify(state));
        } catch (e) { }
    }
    function gasModeActive(service) {
        var state = load(service);
        if (state.n < LIMIT) return false;
        if (!state.since || Date.now() - state.since > GAS_MODE_MS) {
            save(service, { n: 0, since: 0 });
            return false;
        }
        return true;
    }
    function recordFailure(service) {
        var state = load(service);
        var n = state.n + 1;
        save(service, {
            n: n,
            since: n >= LIMIT ? (state.since || Date.now()) : 0
        });
        return n;
    }
    function recordSuccess(service) {
        save(service, { n: 0, since: 0 });
    }
    function timedFetch(url, opts, timeoutMs) {
        var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        var timedOut = false;
        var timer = controller ? setTimeout(function () { timedOut = true; controller.abort(); }, timeoutMs || 20000) : null;
        var o = {};
        Object.keys(opts || {}).forEach(function (k) {
            if (k !== 'idempotent') o[k] = opts[k];
        });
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
    function isGatewayError(res) {
        return res && (res.status === 502 || res.status === 503 || res.status === 504);
    }
    // A request that timed out may still have been executed by the Worker,
    // so it is never replayed to the fallback automatically. Timeouts only
    // switch subsequent requests to the fallback (for GAS_MODE_MS), unless
    // the caller explicitly marks the request idempotent.
    function gbWorkerFetch(service, workerUrl, gasUrl, opts, timeoutMs) {
        var idempotent = !!(opts && opts.idempotent === true);
        if (!gasUrl) return timedFetch(workerUrl, opts, timeoutMs);
        if (gasModeActive(service)) {
            return timedFetch(gasUrl, opts, timeoutMs);
        }
        return timedFetch(workerUrl, opts, timeoutMs).then(function (res) {
            if (isGatewayError(res)) {
                var n = recordFailure(service);
                if (n >= LIMIT && idempotent) {
                    return timedFetch(gasUrl, opts, timeoutMs);
                }
                return res;
            }
            recordSuccess(service);
            return res;
        }, function (e) {
            if (!e || !e.isTimeout) throw e;
            var n = recordFailure(service);
            if (n >= LIMIT && idempotent) {
                return timedFetch(gasUrl, opts, timeoutMs);
            }
            throw e;
        });
    }
    window.GBWorkerFetch = gbWorkerFetch;
    window.GBWorkerFetchReset = function (service) { recordSuccess(service); };
})();
