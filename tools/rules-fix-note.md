# ルール修正メモ: F-1（contractEnabled の自己付与）対応 — v3 → v3.1

- 対象: `tenants/{tenantId}` の `allow update`（tenant_admin 分岐のみ）
- 成果物: `~/workspace/gakuboard-impl/firestore.rules`（v3 全文＋本修正のみ。**未公開・未プッシュ**）
- 根拠: `~/workspace/security-audits/GakuBoard-PENTEST-2026-12-05.md` の F-1（実測で作成 200／丸ごと削除 200／直接変更のみ 403）

## v3 との差分（この1か所だけ。他はバイト単位で同一）

旧（v3）:

```
allow update: if isSuperAdmin()
|| (isTenantAdminOf(tenantId)
&& (!('aiSettings' in resource.data) || !('aiSettings' in request.resource.data)
|| !('contractEnabled' in resource.data.aiSettings) || !('contractEnabled' in request.resource.data.aiSettings)
|| request.resource.data.aiSettings.contractEnabled == resource.data.aiSettings.contractEnabled));
```

新（v3.1）: 上記の `&& (...)` 部分を以下の双方向2句に置換し、直前に説明コメントを追加:

```
&& (
// contractEnabled は tenant_admin には作らせない・消させない・変えさせない
(!('aiSettings' in request.resource.data) || !('contractEnabled' in request.resource.data.aiSettings)
|| (('aiSettings' in resource.data) && ('contractEnabled' in resource.data.aiSettings)
&& request.resource.data.aiSettings.contractEnabled == resource.data.aiSettings.contractEnabled))
&& (!('aiSettings' in resource.data) || !('contractEnabled' in resource.data.aiSettings)
|| (('aiSettings' in request.resource.data) && ('contractEnabled' in request.resource.data.aiSettings)
&& request.resource.data.aiSettings.contractEnabled == resource.data.aiSettings.contractEnabled))
)
```

## なぜ各句が必要か

不変条件の本質は「**更新後の contractEnabled が更新前と同値であること（両方に無い場合も同値とみなす）**」。v3 は「両方に存在する場合のみ同値チェック」が効く一方向の式だったため、片側欠落が常に許可側に倒れた。

- **第1句（request 側に contractEnabled があるなら、resource 側にも同値で存在必須）**
  - 塞ぐもの: aiSettings／contractEnabled の**新規作成**（プローブ1: aiSettings 無し→ `contractEnabled: true` を作れて 200）と、aiSettings はあるが contractEnabled だけ無い状態からの**追加**。
  - 許可するもの: request 側に contractEnabled が無い更新は素通り（usageEnabled のみの新規作成・切替、gakutalkEnabled の切替など）。
- **第2句（resource 側に contractEnabled があるなら、request 側にも同値で存在必須）**
  - 塞ぐもの: aiSettings **丸ごとの削除**（プローブ3: 200 だった）と、aiSettings を残したまま contractEnabled だけ落とす書き換え。削除→再作成の2段階改ざんが成立しなくなる。
  - 許可するもの: resource 側に contractEnabled が無い更新は素通り。
- **両句の等値チェック**: 値の直接変更（プローブ2で既に 403 だった経路）は引き続き拒否。同値を保った usageEnabled 切替は許可。

ケース網羅（resource/request の contractEnabled 状態 → 判定）:

| 更新前 | 更新後 | 判定 | 備考 |
|---|---|---|---|
| 無し | 無し（aiSettings 自体無し含む） | 許可 | gakutalkEnabled 切替など |
| 無し | 無し（usageEnabled のみ新規作成） | 許可 | **正規トグルの要**。素朴な「必須＆同値」式だと壊れるケース |
| 無し | あり | **拒否** | プローブ1（自己付与） |
| あり(X) | あり(X)、usageEnabled 変更 | 許可 | 正規トグル |
| あり(X) | あり(Y≠X) | 拒否 | 直接変更 |
| あり(X) | 無し（aiSettings 丸ごと削除含む） | **拒否** | プローブ3（削除→再作成の前提を潰す） |

## アプリ側の書き込み経路との整合（確認済み）

- `tenant-admin.html` の AI トグル `toggleTenantAI()` は `set({aiSettings: {usageEnabled}}, {merge: true})`。merge 書き込みでは、ルールの `request.resource.data` は**マージ適用後の文書全体**として評価されるため、既存の contractEnabled は保持された状態で判定され、同値条件を満たして許可される（トグル UI 自体も contractEnabled が true のテナントにのみ表示される）。
- `toggleGakuTalk()` は aiSettings に触れないため両句とも素通り。
- super_admin は `isSuperAdmin()` の独立した分岐で従来どおり全て許可（super-admin.html の AI 設定保存＝contractEnabled の正規の書き手）。
- school_admin には v3 時点で tenants 文書の update 権限自体が無い（変更なし）。

## 公開後の確認チェックリスト（Firebase Console Rules Playground）

対象パス: `tenants/{自テナントID}`、認証ユーザーは当該テナントの tenant_admin（users 文書に role/tenantId を持つ状態を再現）で実施。

- [ ] tenant_admin: aiSettings が無い文書で `aiSettings = {usageEnabled: true}` のみ新規設定 → **allow**（正規トグルの保護確認）
- [ ] tenant_admin: aiSettings が無い文書で `aiSettings = {contractEnabled: true, usageEnabled: true}` を新規設定 → **deny**（プローブ1の再現が塞がっていること）
- [ ] tenant_admin: contractEnabled が存在する文書で aiSettings を丸ごと削除（フィールド無しで更新） → **deny**（プローブ3）
- [ ] tenant_admin: contractEnabled の値を true→false（および false→true）に変更 → **deny**
- [ ] tenant_admin: contractEnabled を同値のまま usageEnabled を切替 → **allow**
- [ ] tenant_admin: gakutalkEnabled の切替（aiSettings 不変） → **allow**
- [ ] super_admin: contractEnabled を含む任意の aiSettings 変更 → **allow**
- [ ] 回帰確認: schools の作成、tenant_admin の他テナント文書 update 拒否など、tenants 以外の経路が v3 と同一挙動

## 運用上の付記（ルール外）

- ペンテスト修正案の付記どおり、既存テナント文書で aiSettings 未設定のものが残っていないか、公開後に super_admin 側で目視確認するとよい（未設定でも本修正で自己付与は不可になるが、初期値の有無は運用上の見通しのため）。
- 本修正はルールのみで完結し、アプリ側コードの変更は不要。
