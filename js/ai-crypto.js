// js/ai-crypto.js
//
// AI 利用のハイブリッド暗号化（エンベロープ暗号化）は
// 2026-12-10 の方式変更（ユーザー決定）で廃止した。
//
// 旧方式は利用者ごとの RSA 鍵ペアを端末の IndexedDB に置く設計で、
// 秘密鍵が端末に縛られていた。管理者の端末が変わると秘密鍵が失われ、
// AI 設定の保存も利用者の付与もできなくなる問題が実際に発生したため、
// 簡易方式へ作り替えた。
//
// 新方式（現行）:
// - Gemini API キーは private_config/ai の apiKey フィールドに平文で保存。
// - 読める人は Firestore ルールで super_admin と付与済みユーザー
// （文書の grantedUids に uid が含まれる人）だけに制限する。
// - 付与・取り消しは super-admin.html が grantedUids を編集して行う。
// - 実装は js/ai-service.js（getConfig）と super-admin.html を参照。
//
// このファイルは、参照していた script タグの残りやキャッシュ済み
// ページからの読み込みで 404 / エラーにならないよう、空のスタブとして
// 残している。中身は持たない（AICrypto は定義しない）。
