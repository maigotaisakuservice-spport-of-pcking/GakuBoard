// js/ai-service.js
//
// Gemini API キーの扱い（2026-12-10 簡易方式へ作り替え。ユーザー決定）:
// - キーは URL のクエリ (?key=...) には載せない。Gemini REST が対応する
//   `x-goog-api-key` ヘッダで送る（クエリはプロキシ・ブラウザ履歴・
//   サーバのアクセスログに残りやすいため）。
// - キーの保存は private_config/ai の apiKey フィールド（平文）。
//   読める人は Firestore ルールで「super_admin と、付与されたユーザー
//   （文書の grantedUids に自分の uid が含まれる人）だけ」に制限する。
//   付与・取り消しは super_admin が grantedUids を編集して行う。
//   旧方式（利用者ごとの RSA 鍵ペア + 封筒暗号化、js/ai-crypto.js）は
//   秘密鍵が端末に縛られ、管理者の端末が変わると設定も付与もできなく
//   なる問題があったため廃止した。鍵ペアはもう使わない。
//   旧形式（envelope フィールドのみの文書）が残っている場合は
//   getConfig() は使わず、キーの保存し直しが必要な旨を返す。
// - 鍵そのものの防御は Google 側で行う前提: API 制限（Gemini のみ）、
//   呼び出し元（gakuboard.f5.si）の制限、利用上限。
// - 残存リスク（正直な注記）: キーは呼び出し元のブラウザに届く。
//   付与された利用者は DevTools やネットワーク記録からキーを
//   抜き出せる。本方式が守るのは「読める人の制限」と「利用者ごとの
//   付与・取り消し」であり、サーバ側プロキシの代わりにはならない。
//   真の対策はサーバ側プロキシ経由の呼び出しだが、
//   現行アーキテクチャ（サーバなし・Spark プラン）では対象外。
// - 有効判定だけの場面では checkAvailability() を使い、キーを取得しない
//   (ボタン表示のために平文キーをブラウザへ届けないため)。
// - キーは呼び出しのたびに getConfig() で取得し、呼び出しスコープ内の
//   ローカル変数としてのみ保持する。グローバルへのキャッシュや
//   console への出力はしない。未設定・未付与はそれぞれ
//   区別できる日本語メッセージで返す。
//
// D10: Gemini の応答テキストから JSON を取り出す。モデルが前置き文を付けても
// 最初の {...} を抜き出して読む。読めなければ分かりやすいエラーを投げる。
function parseJsonResponse(text) {
    const cleaned = String(text == null ? '' : text).replace(/```json/g, '').replace(/```/g, '').trim();
    try { return JSON.parse(cleaned); } catch (e) { /* 抽出を試す */ }
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
        try { return JSON.parse(cleaned.slice(start, end + 1)); } catch (e) { /* fall through */ }
    }
    throw new Error('AIの応答をJSONとして読み取れませんでした');
}

// D10: candidates が空 (安全フィルタ等でブロック) の場合は TypeError ではなく明確なエラーを投げる。
function extractGeminiText(data) {
    const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
    const text = parts && parts[0] && parts[0].text;
    if (typeof text !== 'string' || !text) {
        throw new Error('AIから有効な応答が返されませんでした（安全フィルタ等でブロックされた可能性があります）');
    }
    return text;
}

const AIService = {

    /**
     * 有効判定だけを行う (API キーは取得しない)。
     * ボタンの有効/無効表示など、キー自体が不要な場面ではこちらを使うこと。
     * 判定材料は tenants 文書の aiSettings (contractEnabled / usageEnabled) と
     * ログイン状態のみで、private_config/ai は読まない。
     * 注意: 付与状態 (grantedUids) とキーの有無は private_config/ai の中にあるため
     * ここでは判定できない。enabled: true は「契約・利用スイッチ上は有効」の意味で、
     * 未付与・未設定の場合は実際の AI 呼び出し時 (getConfig) に
     * 'not-granted' / 'no-config' のメッセージで分かる。
     * Returns { enabled: boolean, reason?: string, message?: string }
     */
    async checkAvailability(tenantId) {
        const publicDoc = await db.collection('tenants').doc(tenantId).get();
        if (!publicDoc.exists) throw new Error("Tenant not found");

        const pubData = publicDoc.data();
        // usageEnabled はテナント管理者の利用スイッチ。未保存 (undefined) は
        // 「まだ触っていない」状態であり、OFF とはみなさない (契約があれば有効)。
        // 明示的に false の場合のみ利用停止とする。contractEnabled が false/未設定
        // の場合は従来どおり無効 (契約なしで使えるようにはしない)。
        if (!pubData.aiSettings || !pubData.aiSettings.contractEnabled || pubData.aiSettings.usageEnabled === false) {
            return { enabled: false, reason: 'disabled', message: 'AI機能がこのテナントで有効になっていません。' };
        }

        const user = (typeof auth !== 'undefined' && auth.currentUser) ? auth.currentUser : null;
        if (!user) {
            return { enabled: false, reason: 'not-signed-in', message: 'AIを使うにはログインし直してください。' };
        }

        return { enabled: true, reason: 'available' };
    },

    /**
     * Check if AI is enabled for the tenant and get config.
     * 簡易方式 (2026-12-10): private_config/ai を読んで apiKey を返す。
     * 文書を読めるのはルールで super_admin と付与済みユーザー
     * （grantedUids に uid が含まれる人）だけなので、付与されていない
     * ユーザーの読み取りは permission-denied になり、ここで捕捉して
     * 'not-granted' を返す。
     * Returns { enabled: boolean, apiKey: string, models: object }
     * or { enabled: false, reason: string, message: string }.
     * reason: 'disabled' | 'not-signed-in' | 'no-config' | 'not-granted'
     */
    async getConfig(tenantId) {
        // 1. Check Public Settings (Usage Switch) — キー取得なしの判定を再利用
        const availability = await this.checkAvailability(tenantId);
        if (!availability.enabled) return availability;

        // 2. Fetch Private Config (API キー本体。読み取り可否はルールが判定)
        let privateDoc;
        try {
            privateDoc = await db.collection('tenants').doc(tenantId).collection('private_config').doc('ai').get();
        } catch(e) {
            // permission-denied = 付与されていない（または所属外）。
            // エラーオブジェクトはログに出さない（中身に依存しないため）。
            console.warn("AI Key Access Denied");
            return { enabled: false, reason: 'not-granted', message: 'このユーザーにはAIの利用が付与されていません。スーパー管理者に付与を依頼してください。' };
        }
        if (!privateDoc.exists) {
            return { enabled: false, reason: 'no-config', message: 'AIが設定されていません。スーパー管理者に設定を依頼してください。' };
        }

        const privData = privateDoc.data();
        if (!privData.apiKey) {
            // 旧形式（封筒暗号化 envelope のみ）の文書が残っている場合もここ。
            // super_admin が新しいキーを保存し直すと置き換わる。
            return { enabled: false, reason: 'no-config', message: 'AIが設定されていません。スーパー管理者に設定を依頼してください。' };
        }

        return {
            enabled: true,
            apiKey: privData.apiKey,
            models: privData.models || {}
        };
    },

    /**
     * Call Gemini API (Text Generation)
     */
    async callGemini(config, modelName, prompt) {
        if (!config.enabled || !config.apiKey) throw new Error("AI disabled");

        // キーは URL クエリには載せない。x-goog-api-key ヘッダで送る。
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`;

        let response;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': config.apiKey
                },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: prompt }] }]
                })
            });
        } catch (e) {
            // 通信断の TypeError をそのまま出さず、日本語の案内にする
            throw new Error('AIサーバーへの接続に失敗しました。通信環境を確認してください。');
        }

        if (!response.ok) {
            // エラーボディが JSON でない場合 (プロキシの HTML 等) は汎用文言にする
            let message = 'AIサーバーでエラーが発生しました';
            try {
                const err = await response.json();
                if (err.error && err.error.message) message = err.error.message;
            } catch (e) { /* 汎用文言のまま */ }
            throw new Error(message);
        }

        const data = await response.json();
        return extractGeminiText(data);
    },

    /**
     * Call Gemini API (Multimodal / Vision)
     * imageBase64: without prefix, just data
     */
    async callGeminiVision(config, modelName, prompt, imageBase64) {
        if (!config.enabled || !config.apiKey) throw new Error("AI disabled");

        // キーは URL クエリには載せない。x-goog-api-key ヘッダで送る。
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`;

        const body = {
            contents: [{
                parts: [
                    { text: prompt },
                    { inline_data: { mime_type: "image/png", data: imageBase64 } }
                ]
            }]
        };

        let response;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': config.apiKey
                },
                body: JSON.stringify(body)
            });
        } catch (e) {
            // 通信断の TypeError をそのまま出さず、日本語の案内にする
            throw new Error('AIサーバーへの接続に失敗しました。通信環境を確認してください。');
        }

        if (!response.ok) {
            // エラーボディが JSON でない場合 (プロキシの HTML 等) は汎用文言にする
            let message = 'AIサーバーでエラーが発生しました';
            try {
                const err = await response.json();
                if (err.error && err.error.message) message = err.error.message;
            } catch (e) { /* 汎用文言のまま */ }
            throw new Error(message);
        }

        const data = await response.json();
        return extractGeminiText(data);
    },

    // --- Specific Features ---

    async draftAnnouncement(tenantId, topic) {
        const config = await this.getConfig(tenantId);
        if (!config.enabled) throw new Error(config.message || "AI機能が無効です");

        const model = config.models.announce || 'gemini-3.5-flash-lite'; // Fallback to user wish or standard
        const prompt = `
あなたは学校の先生です。以下のトピックについて、保護者や生徒向けのお知らせ文を作成してください。
文体は丁寧で、親しみやすくしてください。

トピック: ${topic}
        `;
        return this.callGemini(config, model, prompt);
    },

    /**
     * 健康観察のリスク分析を外部AIへ送る前に、生徒の氏名を匿名ラベル (生徒A, 生徒B, ...) へ置換する。
     * - 文字列入力: "Student: 氏名," 形式および本文中の当該氏名の出現を置換する。
     * - 配列入力: { studentName/studentId, comment, ... } を氏名なしのテキストへ変換する。
     * 同一氏名には同一ラベルを割り当てる。戻り値の対応表は呼び出し側の画面表示用にのみ使い、外部へは送らない。
     */
    anonymizeRecords(records) {
        const labelFor = new Map();
        const label = (key) => {
            if (!labelFor.has(key)) {
                const idx = labelFor.size;
                labelFor.set(key, '生徒' + String.fromCharCode(65 + (idx % 26)) + (idx >= 26 ? String(Math.floor(idx / 26)) : ''));
            }
            return labelFor.get(key);
        };
        if (Array.isArray(records)) {
            const lines = records.map((r, i) => {
                const key = (r && (r.studentId || r.studentName)) || ('row' + i);
                const comment = (r && (r.comment || r.text || '')) || '';
                return '- ' + label(key) + ': "' + comment + '"';
            });
            return { text: lines.join('\n'), labelFor };
        }
        let text = String(records == null ? '' : records);
        const names = new Set();
        text.replace(/Student:\s*([^,\n]+)/gi, (m, name) => { names.add(name.trim()); return m; });
        text.replace(/(?:生徒名|氏名|名前)\s*[:：]\s*([^,、\n]+)/g, (m, name) => { names.add(name.trim()); return m; });
        names.forEach(name => { if (name) label(name); });
        // 長い氏名から先に置換 (部分一致による誤置換を避ける)
        Array.from(names).sort((a, b) => b.length - a.length).forEach(name => {
            if (!name) return;
            text = text.split(name).join(label(name));
        });
        return { text, labelFor };
    },

    async analyzeDailyRecords(tenantId, recordsText) {
        const config = await this.getConfig(tenantId);
        if (!config.enabled) throw new Error(config.message || "AI機能が無効です");

        const model = config.models.daily || 'gemini-3-pro-preview';
        // 氏名は外部AIへ送らない: 送信前に匿名ラベルへ置換する
        const anonymized = this.anonymizeRecords(recordsText);
        const prompt = `
以下の生徒の毎日の記録（コメント）を分析し、緊急性の高い兆候（いじめ、自殺念慮、家庭内暴力、極度の体調不良など）が含まれていないかチェックしてください。
生徒は匿名ラベル（生徒A、生徒Bなど）で示されています。結果の studentName にはその匿名ラベルをそのまま返してください。
結果はJSON形式で返してください。
形式: { "analysis": [ { "studentName": "生徒A", "score": 1-5 (5 is danger), "reason": "..." } ] }

記録:
${anonymized.text}
        `;
        // Note: Real implementation should enforce JSON mode if supported or parse loosely
        const res = await this.callGemini(config, model, prompt);

        return parseJsonResponse(res);
    },

    async recognizeShape(tenantId, imageBase64) {
        const config = await this.getConfig(tenantId);
        if (!config.enabled) throw new Error(config.message || "AI機能が無効です");

        const model = config.models.whiteboard || 'gemini-3.5-flash-lite';
        const prompt = `
Analyze the hand-drawn stroke in this image.
1. If it looks like a geometric shape (Rectangle, Circle, Triangle, Line), return:
{ "type": "shape", "shape": "rectangle", "x": 0.1, "y": 0.1, "width": 0.5, "height": 0.3, "color": "black" }
(Coordinates 0-1 range).

2. If it looks like handwritten text, OCR it and return:
{ "type": "text", "text": "Hello World", "x": 0.1, "y": 0.1, "color": "black", "fontSize": 20 }
(For fontSize, estimate appropriate size relative to image height assuming image height is 600px).

If unknown/scribble, return { "type": "unknown" }.
Return only valid JSON.
        `;

        const res = await this.callGeminiVision(config, model, prompt, imageBase64);
        return parseJsonResponse(res);
    }
};
