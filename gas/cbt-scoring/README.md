# GakuCabinet 採点検証 GAS（cbt-scoring）

先生クライアントの採点結果をサーバー側で数値検証し、HMAC 署名トークンを
発行する小さな GAS プロジェクト。**2026-12-27 時点で未デプロイ**
（コードと手順書のみ。クライアントは未設定の間、現行動作のまま）。

- GAS 本体: `Code.gs` / `appsscript.json`
- クライアント: `js/cbt-scoring-verify.js`（cbt-api.js への組み込みは未実施）
- テスト: `tests/run-tests.js`（モック、GAS へは貼らない）

## 設計判断: テナント暗号鍵を GAS に置かない「検証のみサーバー」方式

### 検討した方式

| 方式 | 内容 | 判定 |
|---|---|---|
| A. サーバー採点 | GAS がテナント鍵で答案・正解を復号し再採点して点数を書く | **不採用** |
| B. 検証のみ（本実装） | クライアント採点結果＋配点を GAS が検証し、署名トークンを返す。鍵は置かない | **採用** |

### A を不採用にした理由

1. **鍵の置き場所を増やさない。** テナント鍵は既に tenant-key GAS の
   Script Properties に保管され、「鍵に触れるコードと権限を最小限に保つ」
   ため独立プロジェクト化されている。採点は先生向け・高頻度・大きな
   ペイロードを扱う面であり、ここへ鍵を複製するか tenant-key 本体へ
   採点コードを足すと、鍵保有コードの攻撃面がそのまま広がる。
2. **Script Properties の保護水準。** 読み取りはプロジェクト編集者と
   オーナーアカウントに限られるが、HSM/KMS のような鍵の不可視性・
   アクセス単位の監査・自動ローテーションは無い。編集権限の付与ミス、
   オーナーアカウント侵害、将来のコード改変ミスのいずれでも、
   全テナントの全暗号フィールドが復号可能になる。採点検証のためだけに
   このリスクをもう1プロジェクト分負う理由がない。
3. **GAS に AES-GCM が無い。** Utilities はダイジェストと HMAC のみで、
   復号には暗号の自前実装が必要になる。自前暗号は危険であり、
   正解（key/answers）をサーバー側で平文にする面も新たに生む。
4. **書込み権限も持たせない。** GAS が点数を直接書くには Firestore の
   書込みスコープ（ルールを迂回するオーナー OAuth）が必要で、
   プロジェクト侵害時の被害が「全 DB 書込み」に跳ね上がる。
   本プロジェクトは `datastore.readonly` のみ。

### B の仕組みと、得られるもの・得られないもの

GAS は ID トークン検証 → ロール・所属確認（ルール `cbtStaff` と同判定）→
試験文書の平文メタ（`totalPoints` / `questionCount` / `status`）との突合 →
点数の範囲・合計・設問別検証 → 提出済み受験の実在確認、を通った場合のみ、
点数の中身（試験・生徒・受験回数・点数・満点・設問別得点ハッシュ・採点者・
期限・nonce）に束縛した HMAC-SHA256 署名トークン（有効期限10分）を返す。
クライアントはこれを点数文書の平文フィールド `verifyToken` / `verifyExp`
へ保存する。後日 `verifyToken` アクションで署名を再検証でき、
**無署名・改竄された点数を監査で検出**できる。

正直な限界:

- **Firestore ルールは HMAC を検証できない**（ルールに秘密を持てない）。
  したがって「署名なし書込みの完全な遮断」はルール単体では不可能で、
  強制力は (1) 公式クライアントが required モードで保存前に検証を必須化、
  (2) ルールでトークンの存在・形式・期限を要求（下記スニペット）、
  (3) 監査での署名再検証による検出、の組み合わせになる。
  権限のある先生が公式クライアントを迂回して生 API で書く行為そのものは
  止められない（ただし無署名として検出はできる）。これは現行でも
  「先生は自分の試験の点数を書ける」前提であり、本方式は
  バグ・改竄クライアント・うっかりミスへの防御と改竄証跡が主目的。
- **配点そのものの真偽は満点・設問数との一致までしか検証できない。**
  設問別配点は暗号化された content/questions の中にあるため GAS は読めず、
  クライアント申告の配点が合計・件数で試験メタと一致することだけを保証する。
  配点の内訳をすり替えて合計を合わせる改竄は検出できない
  （点数の範囲・合計の検証自体は申告配点に対して厳密に行う）。
- GAS 障害時、required モードでは採点保存が止まる（fail-closed）。
  緊急時は切替フラグを optional / fallback へ戻すか、GAS 側
  `SCORING_ENABLED=false` は「全拒否」なので使わず、クライアント側で戻す。

本プロジェクトが持つ秘密は署名用 HMAC シークレットのみ。漏洩しても
復号はできず、被害は署名偽造に限られ、`rotateScoringSecret()` で
即時ローテーションできる（旧トークンは監査検証のみ継続可能）。

## 切替フラグ（3状態）

`js/cbt-scoring-verify.js` の設定で切り替える。読み込み前に
`window.CBT_SCORING_VERIFY_CONFIG` を置くか、ファイル内の `CONFIG` を書き換える。

| 状態 | 設定 | 挙動 |
|---|---|---|
| fallback | `gasUrl: ''`, `requireServerVerify: false`（既定） | 現行どおりクライアント採点のみ。未デプロイ時はこれ |
| optional | `gasUrl` 設定, `requireServerVerify: false` | 検証を試み成功時のみトークン添付。失敗しても保存続行（移行・様子見） |
| required | `gasUrl` 設定, `requireServerVerify: true` | 検証成功時のみ保存可。失敗・障害で保存を止める |

`requireServerVerify: true` なのに `gasUrl` 空、という設定ミスでは
無検証保存へ落ちず、保存を止めてエラーを出す。

## デプロイ手順（ユーザー / main agent が実施）

前提: tenant-key / support-ticket と同じ Google アカウントで作業し、
そのアカウントに Firestore プロジェクト `gakuboard` の読み取り IAM 権限が
あること（既存 GAS と同じ条件）。

1. [Google Apps Script](https://script.google.com) で新規プロジェクトを作成。
   名前は分かりやすく「GakuBoard GakuCabinet採点検証」等にする。
   **tenant-key プロジェクトには追加しない**（鍵保有面を広げないため）。
2. `Code.gs` の中身を貼り付け、`appsscript.json` を
   プロジェクト設定「appsscript.json マニフェスト ファイルをエディタで表示」
   から同内容に置き換える（スコープは external_request と
   datastore.readonly のみ。書込みスコープを足さない）。
3. プロジェクト設定 → スクリプト プロパティに以下を設定:
   - `FIREBASE_WEB_API_KEY`: `js/firebase-config.js` の `apiKey` と同じ値
   - `SCORING_HMAC_SECRET`: 設定不要（初回利用時に自動生成される。
     値を控える必要も、どこかへ貼る必要もない）
   - `SCORING_ENABLED`: 通常は未設定。`false` で全リクエスト拒否（キルスイッチ）
4. デプロイ → 新しいデプロイ → ウェブアプリ。
   実行ユーザー「自分」、アクセス「全員」（ANYONE_ANONYMOUS。
   認証は ID トークン検証で行う。既存 GAS と同方式）。
   初回は OAuth 同意（外部リクエスト + Firestore 読み取り）が出る。
5. 発行されたウェブアプリ URL を控える。ブラウザで開き
   `{"ok":true,"service":"gakuboard-cbt-scoring-verify"}` が返ることを確認。
6. クライアント組み込み（親担当）:
   - `cbt/` の HTML で `js/cbt-scoring-verify.js` を cbt-api.js より前に読む
   - `js/cbt-api.js` の `saveScores` へ組み込む
     （手順は `js/cbt-scoring-verify.js` 冒頭コメント参照）
   - `firestore.rules` の `cbtScoreWrite` キー許可リストへ
     `'verifyToken', 'verifyExp'` を追加してデプロイ
     （追加前はトークン付き書込みがルールで拒否される）
   - `verifyToken` / `verifyExp` は field-crypto の暗号化対象に**入れない**
7. まず optional（URL 設定のみ）でデモテナント採点を試し、点数文書に
   `verifyToken` が付き、`verifyToken` アクションで `ok:true` になることを確認。
8. 問題なければ `requireServerVerify: true`（required）へ切り替える。
   任意でルールの形式検証も有効化する（下記）。

### ルール側スニペット（任意、required 化と同時推奨）

`cbtScoreWrite` のキー許可リスト追加に加え、次を AND すると
無署名・期限切れトークンの書込みを形式レベルで遮断できる
（署名の真正性自体はルールでは検証できない点に注意）:

```
&& d.get('verifyToken', '') is string
&& d.verifyToken.matches('v1\\.[0-9]+\\.[A-Za-z0-9_-]{16,64}\\.[A-Za-z0-9_-]+')
&& d.get('verifyExp', 0) is int
&& d.verifyExp >= request.time.toMillis()
```

注意: これを入れると fallback / optional 運用の保存（トークン無し）が
全て拒否される。**required 化と同時**に入れ、ロールバック時は先に外す。

## ロールバック手順

1. クライアント設定を `requireServerVerify: false`（optional）または
   `gasUrl: ''`（fallback）へ戻して配信する。これだけで現行動作に戻る。
2. ルールに上記スニペットを入れていた場合は、**先に**ルールから外して
   デプロイする（順序を逆にするとトークン無し保存が拒否され続ける）。
3. GAS 自体を止めたい場合はデプロイをアーカイブする。
   `SCORING_ENABLED=false` は required クライアントの保存を止めるので、
   クライアントを戻した後に使うこと。
4. 署名シークレットが漏れた疑いがある場合は GAS エディタから
   `rotateScoringSecret()` を実行する。新規トークンは新鍵になり、
   既存トークンは監査検証（verifyToken）のみ旧鍵で継続できる。
   旧鍵も無効化したい場合はスクリプト プロパティ
   `SCORING_HMAC_SECRET_PREV` を削除する（過去トークンの監査検証は
   できなくなる）。

## 認可・防御の要点

- ID トークン: Identity Toolkit `accounts:lookup` で検証。無効化アカウント
  拒否、管理者ロールはメール確認済み必須、`users/{uid}` の
  locked / suspended 拒否。照会失敗は fail-closed。
- 権限判定は Firestore ルール `cbtStaff` の鏡写し:
  先生=作成者本人＋自テナント＋自校 / 学校管理者=自テナント＋自校 /
  テナント管理者=scopeType=tenant＋自テナント / super_admin=全件。
  CBT 契約トグル（cbtToggleOn）は GAS では見ない（トグル OFF でも
  トークン発行自体は無害で、書込みはルール側で止まるため）。
- リプレイ防止: nonce 単回使用（uid 単位、10分、CacheService＋ロックで原子化）。
  トークン自体も期限10分＋点数内容への束縛で、再利用しても同一内容の
  再書込みにしかならない。
- レート制限: 認証前 600回/分（全体）、認証後 60回/分（uid 単位）。
  クライアントは50件ずつ分割送信する（500件でも10リクエスト）。
- 秘密・トークン・点数の中身はコードにもログにも書かない。
  ウェブ API キーもスクリプト プロパティから読む。

## 検証（実施済み）

```
node --check (Code.gs を .js として)   # 構文 OK
node --check js/cbt-scoring-verify.js  # 構文 OK
node gas/cbt-scoring/tests/run-tests.js  # モック 31 passed, 0 failed
```

テスト内容: 正規採点の受理とトークン発行、満点超過・合計不一致・
設問別配点超過・配点合計不一致・設問数不一致・受験記録なし・未提出・
作成者でない先生・他校管理者・生徒ロール・不正トークンの拒否、
nonce リプレイ拒否、署名改竄・点数改竄・期限切れトークンの拒否、
ローテーション、キルスイッチ、クライアント3状態
（fallback / optional 成功・失敗 / required 失敗 / 設定ミス）。

未検証: 実 GAS デプロイ、実 Firestore REST（batchGet 含む）、
実 ID トークンでの疎通、cbt-api.js 組み込み後の実採点保存。
デプロイ手順 5〜7 で確認すること。
