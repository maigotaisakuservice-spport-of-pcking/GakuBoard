const AI_SUSPENDED_MESSAGE = '現在利用できません（MiikunAI移行中）';

const AIService = {

    async checkAvailability(tenantId) {
        return { enabled: false, reason: 'suspended', message: AI_SUSPENDED_MESSAGE };
    },

    async getConfig(tenantId) {
        return { enabled: false, reason: 'suspended', message: AI_SUSPENDED_MESSAGE };
    },

    async callGemini(config, modelName, prompt) {
        throw new Error(AI_SUSPENDED_MESSAGE);
    },

    async callGeminiVision(config, modelName, prompt, imageBase64) {
        throw new Error(AI_SUSPENDED_MESSAGE);
    },


    async draftAnnouncement(tenantId, topic) {
        throw new Error(AI_SUSPENDED_MESSAGE);
    },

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
