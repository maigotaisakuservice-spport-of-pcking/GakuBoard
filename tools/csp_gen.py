#!/usr/bin/env python3
# CSP meta 生成・適用 (GakuBoard)。インライン script/style は sha256 ハッシュで許可し、
# インラインハンドラ属性は script-src-attr 'unsafe-inline' で許可する
# (動的生成ハンドラが多く、ハッシュ列挙漏れでボタンが壊れるため)。
# インライン script/style を編集したら本スクリプトを再実行してハッシュを更新すること。
import re, glob, hashlib, base64, os, sys

ROOT = os.path.expanduser('~/workspace/gakuboard-impl')
os.chdir(ROOT)
VER = '20261227'

FIREBASE_CONNECT = ("https://firestore.googleapis.com wss://firestore.googleapis.com "
    "https://identitytoolkit.googleapis.com https://securetoken.googleapis.com "
    "https://www.googleapis.com https://script.google.com https://script.googleusercontent.com")
AUTH_FRAME = "https://gakuboard.firebaseapp.com https://accounts.google.com"
CDNJS = "https://cdnjs.cloudflare.com"
GSTATIC = "https://www.gstatic.com https://apis.google.com"
UNPKG = "https://unpkg.com"
PEER_CONNECT = "https://0.peerjs.com wss://0.peerjs.com"
AI_CONNECT = ""  # Q4=C 外部API即時停止 (2026-12-27): 外部AIへの接続許可は付けない (MiikunAI移行中)

# ページ別追加許可 (棚卸し結果に基づく)
EXTRA = {
 'login.html': dict(script="https://js.hcaptcha.com https://*.hcaptcha.com",
                    connect="https://*.hcaptcha.com",
                    frame="https://*.hcaptcha.com",
                    style="https://*.hcaptcha.com"),
 'meeting.html': dict(script=UNPKG, connect=PEER_CONNECT),
 'screenshare.html': dict(script=UNPKG, connect=PEER_CONNECT),
 'whiteboard.html': dict(script=UNPKG, connect=PEER_CONNECT + " https:"),
 'school-admin.html': dict(connect=AI_CONNECT, img="https:"),
 'tenant-admin.html': dict(connect=AI_CONNECT, img="https:"),
 'student-dashboard.html': dict(connect=AI_CONNECT, img="https:"),
 'teacher-dashboard.html': dict(connect=AI_CONNECT, img="https:"),
 'demo/screenshare.html': dict(script=UNPKG, connect=PEER_CONNECT),
 'demo/whiteboard.html': dict(script=UNPKG, connect=PEER_CONNECT),
}
KEY_ISSUE_PAGES = {'super-admin.html','tenant-admin.html','school-admin.html','quiz.html','cbt/index.html'}

def hashes(s, tag):
    out = []
    for m in re.finditer(r'<%s(?![^>]*\bsrc=)[^>]*>(.*?)</%s>' % (tag, tag), s, re.S):
        body = m.group(1).replace('\r\n', '\n').replace('\r', '\n')
        h = base64.b64encode(hashlib.sha256(body.encode('utf-8')).digest()).decode()
        out.append("'sha256-%s'" % h)
    return sorted(set(out))

def build_csp(path, s):
    extra = EXTRA.get(path, {})
    is_static = path == 'index.html' or path.startswith('site/')
    is_demo = path.startswith('demo/')
    is_qa = path == 'qa.html'
    firebase = not (is_static or is_demo or is_qa)
    cdnjs = not is_static  # index/site は自サイト CSS のみ
    script_hosts = []
    if firebase: script_hosts.append(GSTATIC)
    if extra.get('script'): script_hosts.append(extra['script'])
    style_hosts = ([CDNJS] if cdnjs else []) + ([extra['style']] if extra.get('style') else [])
    script_hashes = hashes(s, 'script')
    style_hashes = hashes(s, 'style')
    connect = ["'self'"]
    if firebase: connect.append(FIREBASE_CONNECT)
    if extra.get('connect'): connect.append(extra['connect'])
    frame = []
    if firebase: frame.append(AUTH_FRAME)
    if extra.get('frame'): frame.append(extra['frame'])
    img = ["'self'", 'data:', 'blob:'] + ([extra['img']] if extra.get('img') else [])
    font = ["'self'"] + ([CDNJS] if cdnjs else []) + ['data:']
    d = []
    d.append("default-src 'none'")
    # script-src は script-src-elem/attr 未対応ブラウザ向けフォールバック
    d.append("script-src 'self' " + ' '.join(script_hosts + ["'unsafe-inline'"]))
    d.append("script-src-elem 'self' " + ' '.join(script_hosts + script_hashes))
    d.append("script-src-attr 'unsafe-inline'")
    d.append("style-src 'self' " + ' '.join(style_hosts + ["'unsafe-inline'"]))
    d.append("style-src-elem 'self' " + ' '.join(style_hosts + style_hashes))
    d.append("style-src-attr 'unsafe-inline'")
    d.append("font-src " + ' '.join(font))
    d.append("img-src " + ' '.join(img))
    d.append("media-src 'self' data: blob:")
    d.append("connect-src " + ' '.join(connect))
    d.append("frame-src " + (' '.join(frame) if frame else "'none'"))
    d.append("worker-src 'self' blob:")
    d.append("manifest-src 'self'")
    d.append("object-src 'none'")
    d.append("base-uri 'self'")
    d.append("form-action 'self'")
    return '; '.join(x.strip() for x in d)

COMMENT = ("<!-- CSP: GitHub Pages はヘッダーを付けられないため meta で指定。"
           "インライン script/style は sha256 ハッシュ許可、ハンドラ属性は script-src-attr で許可。"
           "インライン script/style を編集したらハッシュ再生成が必要。"
           "frame-ancestors は meta で無効なためクリックジャッキング対策は js/frame-guard.js -->")

for path in sorted(glob.glob('**/*.html', recursive=True)):
    s = open(path, encoding='utf-8').read()
    orig = s
    prefix = '../' if '/' in path else ''
    # frame-guard を CSP meta 直後へ (未挿入の場合)
    if 'frame-guard.js' not in s:
        tag = '<script src="%sjs/frame-guard.js?v=%s"></script>' % (prefix, VER)
        s, n = re.subn(r'(<meta http-equiv="Content-Security-Policy"[^>]*>)',
                       r'\1' + tag, s, count=1)
        assert n == 1, path
    # key-issue を </body> 直前へ (対象ページのみ、未挿入の場合)
    if path in KEY_ISSUE_PAGES and 'key-issue.js' not in s:
        tag = '<script src="%sjs/key-issue.js?v=%s"></script>' % (prefix, VER)
        assert '</body>' in s, path
        s = s.replace('</body>', tag + '</body>', 1)
    if path == 'cbt/index.html':
        # cbt は既存の厳格 CSP (ハッシュのみ) を維持する
        if s != orig:
            open(path, 'w', encoding='utf-8').write(s)
            print(path, 'scripts inserted, CSP kept')
        continue
    csp = build_csp(path, s)
    s2, n = re.subn(r'<meta http-equiv="Content-Security-Policy" content="[^"]*">',
                    '<meta http-equiv="Content-Security-Policy" content="%s">' % csp, s, count=1)
    assert n == 1, path
    s = s2
    if COMMENT not in s:
        s = s.replace('<meta http-equiv="Content-Security-Policy"',
                      COMMENT + '<meta http-equiv="Content-Security-Policy"', 1)
    if s != orig:
        open(path, 'w', encoding='utf-8').write(s)
    print(path, 'csp bytes', len(csp))
