# AI ハイブリッド暗号化（エンベロープ暗号化）— v3.2 メモ

- 対象: `js/ai-crypto.js`（新規）、`js/ai-service.js`（getConfig 書き換え）、
  `super-admin.html`（AI設定モーダル＋付与・移行 UI）、`firestore.rules`（v3.2 草案）、`qa.html`
- 成果物: `~/workspace/gakuboard-impl/` 内。**未公開・未プッシュ。ルール v3.2 は未公開。**

## 目的

AI 機能（SOS分析・AI下書き・図形認識）を super_admin だけでなく
teacher / school_admin / tenant_admin にも広げる。ただし Gemini API キーを
平文で Firestore に置いたまま読める範囲を広げるのはしない。
キーはハイブリッド暗号化（エンベロープ暗号化）して保存し、利用者ごとに
付与・取り消しできる形にする。

## 暗号の流れ

1. **利用者の鍵ペア**: 各利用者がブラウザで RSA-OAEP 2048 の鍵ペアを生成する。
   秘密鍵は抽出不可 (non-extractable) の CryptoKey としてその端末の
   IndexedDB（`gakuboard-ai-keys`）にだけ保存する。サーバには送らない。
   公開鍵は JWK として `users/{uid}.publicKey` に保存する。
   鍵ペアは `AICrypto.ensureKeypair(uid)` が作る。ダッシュボードで
   `getConfig()` が呼ばれたときに遅延生成される（ログイン画面は触らない）。
   users 文書に公開鍵があるのに端末に秘密鍵が無い場合（別端末）は、
   新しい鍵で上書きしない。既存のラップ済み DEK が無効になるため。
   その場合は「再付与が必要」という明確なエラーを返す。
2. **エンベロープ**: Gemini キーは毎回ランダムな AES-256-GCM のデータ鍵 (DEK) で
   暗号化する。DEK は各利用者の RSA 公開鍵でラップする。
   `private_config/ai` に置くのは `{version:1, alg, iv, ciphertext, wrappedKeys:{uid: base64}}`
   のみ。平文キーは Firestore に書かない。
3. **利用**: `AIService.getConfig()` がエンベロープを読み、自分の秘密鍵で
   DEK を開き、キーを復号して使う（送信は従来どおり `x-goog-api-key` ヘッダ）。
   復号失敗・未付与・鍵なしはそれぞれ区別できる日本語メッセージで返す。
4. **付与・取り消し**（super-admin.html の AI設定モーダル）:
   付与は自分の秘密鍵で DEK を開き、対象ユーザーの公開鍵でラップし直して
   `wrappedKeys.<uid>` に追加する。取り消しはその項目を削除する。
   対象ユーザーの公開鍵がまだ無い場合は付与できない（本人がダッシュボードを
   開くと鍵が作られる）。
5. **移行**（super-admin のみ、明示的なボタン＋確認）:
   旧形式の平文 `apiKey` を読み、テナント内の公開鍵を持つ全 AI 対象ユーザー
   （+自分）向けにエンベロープを作り、書き込んで平文フィールドを削除する。
   移行するまで `getConfig()` は旧形式を使わず「移行が必要」と返す。
   移行は元に戻せない（戻すにはキーを再入力して保存し直す）。

## ルールの差分（v3.1 → v3.2 草案）

変更は 2 か所のみ（+コメント）:

1. **`tenants/{tenantId}/private_config/ai`**
   - 旧: `allow read, write: if isSuperAdmin();`
   - 新: read は super_admin と同一テナントの teacher / school_admin / tenant_admin。
     文書には暗号文しか無いため、読めても平文キーは漏れない。
     write は super_admin のみで、かつ `!('apiKey' in request.resource.data)` を
     追加し、平文フィールドを含む書き込みを拒否する（旧形式の再保存を防ぐ）。
     移行時の書き込みは `FieldValue.delete()` で apiKey を消すため、
     マージ適用後の文書に apiKey は無く、通る。
     注意: 旧形式が残っている間、モデル設定だけの更新も同じ理由で拒否される。
     アプリ側はその場合「先に移行してください」と案内する。
2. **`users/{userId}` allow update に 1 分岐を追加**
   - 本人が自分の `publicKey` だけを書き換える更新を許可する。
     `request.resource.data.diff(resource.data).affectedKeys().hasOnly(['publicKey'])`
     で publicKey 以外の変更は通らない。
     （既存の本人更新の分岐でも publicKey の追加は通るが、ここで意図を明示する）
3. **変更なし**: tenant_admin の `aiSettings.usageEnabled` トグル経路、
   `contractEnabled` の不変条件（v3.1）、その他すべてのルール。

## 脅威モデル（正直な注記）

- 守るもの: 保存時の平文露出（Firestore を読めても暗号文しか見えない）、
  利用者ごとの付与・取り消し（取り消されたユーザーのラップ済み DEK は消える）。
- 守らないもの: 復号されたキーは認可された利用者のブラウザに届くため、
  その利用者が決意すれば DevTools やネットワーク記録から抜き出せる。
  取り消し後に利用者が既に抜き出したキーを無効化することもできない。
  真の対策はサーバ側プロキシ経由の呼び出しだが、現行アーキテクチャ
  （サーバなし・Spark プラン）では対象外。キーの漏洩が疑われる場合は
  Google Cloud Console でキーをローテーションすること。
- 端末依存: 秘密鍵は端末ごとに存在する。端末を変えると鍵ペアを作り直し、
  管理者の再付与が必要になる。

## 公開後の確認チェックリスト（Firebase Console Rules Playground）

対象パス: `tenants/{自テナントID}/private_config/ai`、および `users/{uid}`。

- [ ] 同テナントの teacher: private_config/ai の read → **allow**
- [ ] 他テナントの teacher: private_config/ai の read → **deny**
- [ ] 未ログイン: private_config/ai の read → **deny**
- [ ] tenant_admin: private_config/ai の write → **deny**
- [ ] super_admin: private_config/ai の write（envelope のみ）→ **allow**
- [ ] super_admin: private_config/ai の write（apiKey フィールドを含む）→ **deny**
- [ ] 本人: 自分の users 文書で publicKey のみの更新 → **allow**
- [ ] 本人: 自分の users 文書で publicKey + role の変更 → **deny**
- [ ] 回帰確認: tenant_admin の usageEnabled トグル、contractEnabled 不変は v3.1 と同一

## 公開後の運用手順（初回）

1. ルール v3.2 を公開する（上記チェックリストで確認してから）。
2. コードをプッシュ・公開する（`js/ai-crypto.js`、`js/ai-service.js`、
   `super-admin.html`、`qa.html`、各ページのスクリプト追加）。
3. super_admin が AI設定モーダルを開き、旧形式のキーがあれば
   「暗号化形式へ移行する」で移行する（平文キーが削除される）。
4. 付与一覧から teacher / school_admin / tenant_admin に付与する。
   鍵がまだ無いユーザーには「鍵なし」と出る。その本人がダッシュボードを
   開くと鍵が作られるので、後で付与する。
5. 付与されたユーザーで SOS分析・AI下書き・図形認識が使えることを確認する。
