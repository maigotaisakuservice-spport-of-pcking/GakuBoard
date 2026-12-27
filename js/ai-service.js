// js/ai-service.js
//
// Q4=C 外部API即時停止 (2026-12-27):
// - 外部AI (旧 Gemini) への送信は全面停止。MiikunAI へ移行中。
// - 既存の private_config/ai 実データ (APIキー・付与状態) は削除しないが、
//   本ファイルからは一切読み取らない (キー取得もしない)。
// - 呼び出し元が壊れないよう、既存の関数名・戻り値の形は維持し、
//   「現在利用できません（MiikunAI移行中）」を返す / 例外で知らせる。
// - anonymizeRecords() は外部送信を伴わないローカル処理のため温存する。
// - MiikunAI 接続時はこのファイルを差し替えること。旧外部APIの
//   エンドポイント・キー送信コードはここに残していない。

const AI_SUSPENDED_MESSAGE = '現在利用できません（MiikunAI移行中）';

const AIService = {

    /**
     * 有効判定。停止中のため、契約・付与状態によらず常に無効を返す。
     * Firestore (tenants / private_config/ai) は読まない。
     * Returns { enabled: false, reason: 'suspended', message: string }
     */
    async checkAvailability(tenantId) {
        return { enabled: false, reason: 'suspended', message: AI_SUSPENDED_MESSAGE };
    },

    /**
     * 旧: private_config/ai を読んで API キーを返していた。
     * 停止中のため読み取りを行わず、常に無効を返す (キーは返さない)。
     * Returns { enabled: false, reason: 'suspended', message: string }
     */
    async getConfig(tenantId) {
        return { enabled: false, reason: 'suspended', message: AI_SUSPENDED_MESSAGE };
    },

    // 旧外部API呼び出し (互換のため関数名のみ維持)。送信はしない。
    async callGemini(config, modelName, prompt) {
        throw new Error(AI_SUSPENDED_MESSAGE);
    },

    // 旧外部API呼び出し (互換のため関数名のみ維持)。送信はしない。
    async callGeminiVision(config, modelName, prompt, imageBase64) {
        throw new Error(AI_SUSPENDED_MESSAGE);
    },

    // --- Specific Features (いずれも停止中) ---

    async draftAnnouncement(tenantId, topic) {
        throw new Error(AI_SUSPENDED_MESSAGE);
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
        throw new Error(AI_SUSPENDED_MESSAGE);
    },

    async recognizeShape(tenantId, imageBase64) {
        throw new Error(AI_SUSPENDED_MESSAGE);
    }
};
