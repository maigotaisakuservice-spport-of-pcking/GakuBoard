// js/ai-service.js
//
// Gemini API キーの扱い（2026-12-06 見直し）:
// - キーは URL のクエリ (?key=...) には載せない。Gemini REST が対応する
//   `x-goog-api-key` ヘッダで送る（クエリはプロキシ・ブラウザ履歴・
//   サーバのアクセスログに残りやすいため）。
// - キーの読み取りは Firestore ルールで super_admin のみに制限されている
//   （tenants/{id}/private_config/ai は read/write とも isSuperAdmin()）。
//   そのため getConfig() がキーを返せるのは super_admin のセッションだけで、
//   teacher / school_admin / tenant_admin には {enabled:false} が返り、
//   SOS分析・AI下書き・図形認識のボタンは表示されない。
//   これはルール v3 の意図した設計だが、結果として AI 機能は現在
//   super_admin しか使えない。誰が使えるべきかは製品判断（ルール変更）が必要。
// - 残存リスク（正直な注記）: キーは今も呼び出し元のブラウザに届く。
//   そのロールの決意した利用者は DevTools やネットワーク記録からキーを
//   抜き出せる。真の対策はサーバ側プロキシ経由の呼び出しだが、
//   現行アーキテクチャ（サーバなし・Spark プラン）では対象外。
// - キーは呼び出しのたびに getConfig() で取得し、呼び出しスコープ内の
//   ローカル変数としてのみ保持する。グローバルへのキャッシュや
//   console への出力はしない。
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
     * Check if AI is enabled for the tenant and get config.
     * Returns { enabled: boolean, apiKey: string, models: object } or throws error.
     */
    async getConfig(tenantId) {
        // 1. Check Public Settings (Usage Switch)
        const publicDoc = await db.collection('tenants').doc(tenantId).get();
        if (!publicDoc.exists) throw new Error("Tenant not found");

        const pubData = publicDoc.data();
        if (!pubData.aiSettings || !pubData.aiSettings.contractEnabled || !pubData.aiSettings.usageEnabled) {
            return { enabled: false };
        }

        // 2. Fetch Private Key (Only if role permits)
        try {
            const privateDoc = await db.collection('tenants').doc(tenantId).collection('private_config').doc('ai').get();
            if (!privateDoc.exists) return { enabled: false, reason: "No config" };

            const privData = privateDoc.data();
            return {
                enabled: true,
                apiKey: privData.apiKey,
                models: privData.models || {}
            };
        } catch(e) {
            // エラーオブジェクトはログに出さない（中身に依存しないため）。
            console.warn("AI Key Access Denied");
            return { enabled: false, reason: "Access Denied" };
        }
    },

    /**
     * Call Gemini API (Text Generation)
     */
    async callGemini(config, modelName, prompt) {
        if (!config.enabled || !config.apiKey) throw new Error("AI disabled");

        // キーは URL クエリには載せない。x-goog-api-key ヘッダで送る。
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`;

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': config.apiKey
            },
            body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }]
            })
        });

        if (!response.ok) {
            const err = await response.json();
            throw new Error(err.error?.message || "Gemini API Error");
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

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': config.apiKey
            },
            body: JSON.stringify(body)
        });

        if (!response.ok) {
            const err = await response.json();
            throw new Error(err.error?.message || "Gemini Vision API Error");
        }

        const data = await response.json();
        return extractGeminiText(data);
    },

    // --- Specific Features ---

    async draftAnnouncement(tenantId, topic) {
        const config = await this.getConfig(tenantId);
        if (!config.enabled) throw new Error("AI機能が無効です");

        const model = config.models.announce || 'gemini-2.5-flash-lite'; // Fallback to user wish or standard
        const prompt = `
あなたは学校の先生です。以下のトピックについて、保護者や生徒向けのお知らせ文を作成してください。
文体は丁寧で、親しみやすくしてください。

トピック: ${topic}
        `;
        return this.callGemini(config, model, prompt);
    },

    /**
     * 健康/SOS分析を外部AIへ送る前に、生徒の氏名を匿名ラベル (生徒A, 生徒B, ...) へ置換する。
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
        if (!config.enabled) throw new Error("AI機能が無効です");

        const model = config.models.daily || 'gemini-3-pro-preview';
        // 氏名は外部AIへ送らない: 送信前に匿名ラベルへ置換する
        const anonymized = this.anonymizeRecords(recordsText);
        const prompt = `
以下の生徒の毎日の記録（コメント）を分析し、緊急性の高いSOS（いじめ、自殺念慮、家庭内暴力、極度の体調不良など）が含まれていないかチェックしてください。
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
        if (!config.enabled) throw new Error("AI機能が無効です");

        const model = config.models.whiteboard || 'gemini-2.5-flash';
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
