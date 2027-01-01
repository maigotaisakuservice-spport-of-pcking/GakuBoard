(function () {
    'use strict';

    var TEXT_TYPES = { text: 1, search: 1, email: 1, url: 1, tel: 1, '': 1 };

    function isTextField(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.tagName === 'TEXTAREA') return true;
        if (el.tagName !== 'INPUT') return false;
        return !!TEXT_TYPES[(el.getAttribute('type') || '').toLowerCase()];
    }

    function isRequiredField(el) {
        return el.hasAttribute('required') || el.hasAttribute('data-gb-required');
    }

    function findLabel(el) {
        if (el.id) {
            var byFor = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
            if (byFor) return byFor;
        }
        var wrap = el.closest ? el.closest('label') : null;
        if (wrap) return wrap;
        var prev = el.previousElementSibling;
        while (prev) {
            if (prev.tagName === 'LABEL') return prev;
            if (prev.querySelector && prev.querySelector('input,select,textarea')) break;
            prev = prev.previousElementSibling;
            break;
        }
        return null;
    }

    function markRequired(el) {
        if (!isRequiredField(el) || el.hasAttribute('data-gb-no-required')) return;
        el.setAttribute('aria-required', 'true');
        var label = findLabel(el);
        if (!label || label.querySelector('.gb-required')) return;
        if (/必須/.test(label.textContent)) return;
        var mark = document.createElement('span');
        mark.className = 'gb-required';
        mark.textContent = '（必須）';
        label.appendChild(mark);
    }

    function updateCounter(el) {
        var counter = el._gbCounter;
        if (!counter) return;
        var max = el.maxLength;
        var len = (el.value || '').length;
        counter.textContent = len + ' / ' + max;
        counter.classList.toggle('gb-char-count-full', len >= max);
    }

    function addCounter(el) {
        if (!isTextField(el) || el.hasAttribute('data-gb-no-count')) return;
        if (!el.maxLength || el.maxLength < 0) return;
        if (el._gbCounter) { updateCounter(el); return; }
        var counter = document.createElement('span');
        counter.className = 'gb-char-count';
        counter.setAttribute('aria-hidden', 'true');
        el._gbCounter = counter;
        if (el.parentNode) el.parentNode.insertBefore(counter, el.nextSibling);
        el.addEventListener('input', function () { updateCounter(el); });
        updateCounter(el);
    }

    function resolveField(field) {
        if (typeof field === 'string') return document.getElementById(field);
        return field || null;
    }

    function gbFieldError(field, message, opts) {
        var el = resolveField(field);
        if (!el || !el.parentNode) return false;
        gbClearFieldError(el);
        var err = document.createElement('span');
        err.className = 'gb-field-error';
        err.setAttribute('role', 'alert');
        err.textContent = message;
        var anchor = el._gbCounter || el;
        anchor.parentNode.insertBefore(err, anchor.nextSibling);
        el._gbError = err;
        el.setAttribute('aria-invalid', 'true');
        if (!el._gbErrorClearBound) {
            el._gbErrorClearBound = true;
            el.addEventListener('input', function () { gbClearFieldError(el); });
            el.addEventListener('change', function () { gbClearFieldError(el); });
        }
        if (el.focus && !(opts && opts.focus === false)) el.focus();
        return true;
    }

    function gbClearFieldError(field) {
        var el = resolveField(field);
        if (!el) return;
        if (el._gbError && el._gbError.parentNode) el._gbError.parentNode.removeChild(el._gbError);
        el._gbError = null;
        el.removeAttribute('aria-invalid');
    }

    function bindRequiredBlur(el) {
        if (!isRequiredField(el) || el._gbBlurBound) return;
        el._gbBlurBound = true;
        el.addEventListener('blur', function () {
            if (!(el.value || '').trim()) {
                var label = findLabel(el);
                var name = label ? label.textContent.replace(/（必須）/g, '').trim() : '';
                gbFieldError(el, name ? '「' + name + '」を入力してください' : '入力してください', { focus: false });
            }
        });
    }

    function enhanceField(el) {
        markRequired(el);
        addCounter(el);
        bindRequiredBlur(el);
    }

    function markNewTab(a) {
        if (!a) return;
        var rel = (a.getAttribute('rel') || '').split(/\s+/).filter(Boolean);
        ['noopener', 'noreferrer'].forEach(function (token) {
            if (rel.indexOf(token) === -1) rel.push(token);
        });
        a.setAttribute('rel', rel.join(' '));
        if (a._gbNewTabMarked) return;
        a._gbNewTabMarked = true;
        if (!a.getAttribute('title')) a.setAttribute('title', '新しいタブで開きます');
        if (/新しいタブ/.test(a.textContent || '')) return;
        if (a.querySelector('img')) return;
        var mark = document.createElement('span');
        mark.className = 'gb-newtab';
        mark.setAttribute('aria-hidden', 'true');
        mark.textContent = '↗';
        a.appendChild(mark);
        var label = (a.getAttribute('aria-label') || a.textContent || '').trim();
        if (label && !/新しいタブ/.test(label)) {
            a.setAttribute('aria-label', label + '（新しいタブで開きます）');
        }
    }

    function scan(root) {
        if (!root || root.nodeType !== 1) return;
        if (root.matches && root.matches('input,textarea,select')) enhanceField(root);
        if (root.matches && root.matches('a[target="_blank"]')) markNewTab(root);
        if (root.querySelectorAll) {
            root.querySelectorAll('input,textarea,select').forEach(enhanceField);
            root.querySelectorAll('a[target="_blank"]').forEach(markNewTab);
        }
    }

    function init() {
        scan(document.body);
        if (typeof MutationObserver !== 'undefined' && document.body) {
            var observer = new MutationObserver(function (mutations) {
                mutations.forEach(function (m) {
                    m.addedNodes.forEach(function (node) { scan(node); });
                });
            });
            observer.observe(document.body, { childList: true, subtree: true });
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    var gbInFlight = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;
    var gbInFlightKeys = {};

    function gbGuardSubmit(key, fn) {
        var store = null, mapKey = null;
        if (key && (typeof key === 'object' || typeof key === 'function') && gbInFlight) {
            store = gbInFlight; mapKey = key;
            if (store.get(mapKey)) return Promise.resolve(false);
            store.set(mapKey, true);
        } else {
            mapKey = String(key);
            if (gbInFlightKeys[mapKey]) return Promise.resolve(false);
            gbInFlightKeys[mapKey] = true;
        }
        return Promise.resolve().then(fn).then(function (result) {
            return result === undefined ? true : result;
        }).finally(function () {
            if (store) store.delete(mapKey);
            else delete gbInFlightKeys[mapKey];
        });
    }

    function gbWithBusy(btn, busyText, fn) {
        var el = resolveField(btn);
        if (!el) return gbGuardSubmit(fn, fn);
        return gbGuardSubmit(el, async function () {
            var origHtml = el.innerHTML;
            var origDisabled = !!el.disabled;
            el.disabled = true;
            el.setAttribute('aria-busy', 'true');
            if (busyText) {
                el.innerHTML = '';
                var sp = document.createElement('span');
                sp.className = 'gb-spinner';
                sp.setAttribute('aria-hidden', 'true');
                el.appendChild(sp);
                el.appendChild(document.createTextNode(' ' + busyText));
            }
            try {
                return await fn();
            } finally {
                el.innerHTML = origHtml;
                el.disabled = origDisabled;
                el.removeAttribute('aria-busy');
            }
        });
    }

    document.addEventListener('submit', function (e) {
        var form = e.target;
        if (!form || form.tagName !== 'FORM') return;
        var now = Date.now();
        if (form._gbLastSubmitAt && now - form._gbLastSubmitAt < 1000) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        form._gbLastSubmitAt = now;
    }, true);

    window.gbFieldError = gbFieldError;
    window.gbClearFieldError = gbClearFieldError;
    window.gbGuardSubmit = gbGuardSubmit;
    window.gbWithBusy = gbWithBusy;
})();
