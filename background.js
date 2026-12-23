// 公開版預設關閉詳細 log，避免洗版使用者的 Console。除錯時可手動改成 true。
const DEBUG_MODE = false;
function debugLog(...args) {
    if (DEBUG_MODE) console.log(...args);
}

// ===== 翻譯引擎設定 =====
// OpenAI 與 DeepSeek 都使用相容的 Chat Completions API 格式，可以共用同一支呼叫函式。
const PROVIDER_LABELS = {
    gemini: 'Gemini',
    openai: 'OpenAI',
    deepseek: 'DeepSeek'
};

const OPENAI_COMPATIBLE_CONFIG = {
    openai: {
        endpoint: 'https://api.openai.com/v1/chat/completions',
        model: 'gpt-6-luna' // gpt-4o-mini 將於 2027/1/14 停用
    },
    deepseek: {
        endpoint: 'https://api.deepseek.com/chat/completions',
        model: 'deepseek-flash' // 官方目前的正式名稱；舊名 deepseek-v4-flash 只是暫時轉址
    }
};

// 平常固定使用這個模型，讓速度、費用與品質一致；它預設就是最低的思考等級，不需另外設定。
// 只有在 Google 停用它時，才會自動改用其他可用的模型。
const GEMINI_MODEL = 'models/gemini-3.5-flash-lite';

const API_REQUEST_TIMEOUT_MS = 30000;
const MAX_BATCH_LINES = 100;
const MAX_MISSING_LINE_RATIO = 0.1; // AI 漏翻的行數在此比例內時以原文代替，超過就重試
const MAX_BATCH_TEXT_CHARS = 200000;

function validateTranslationTexts(texts) {
    return Array.isArray(texts) &&
        texts.length > 0 &&
        texts.length <= MAX_BATCH_LINES &&
        texts.every(text => typeof text === 'string') &&
        texts.reduce((total, text) => total + text.length, 0) <= MAX_BATCH_TEXT_CHARS;
}

function isTrustedYouTubeSender(sender) {
    try {
        const senderUrl = new URL(sender.url || (sender.tab && sender.tab.url) || '');
        const hostname = senderUrl.hostname.toLowerCase();
        return senderUrl.protocol === 'https:' &&
            (hostname === 'youtube.com' || hostname.endsWith('.youtube.com'));
    } catch (e) {
        return false;
    }
}

async function fetchJsonWithTimeout(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_REQUEST_TIMEOUT_MS);
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        const responseText = await response.text();
        let data;
        try {
            data = JSON.parse(responseText);
        } catch (e) {
            throw new Error(`翻譯服務回應格式異常（HTTP ${response.status}）`);
        }
        if (!response.ok && !data.error) {
            throw new Error(`翻譯服務請求失敗（HTTP ${response.status}）`);
        }
        return data;
    } catch (error) {
        if (error && error.name === 'AbortError') {
            throw new Error(`翻譯服務超過 ${API_REQUEST_TIMEOUT_MS / 1000} 秒未回應`);
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request && request.action === "translate_batch") {
        const texts = request.texts;

        if (!isTrustedYouTubeSender(sender)) {
            sendResponse({ success: false, error: '拒絕非 YouTube 頁面的翻譯請求' });
            return false;
        }

        if (!validateTranslationTexts(texts)) {
            sendResponse({ success: false, error: '字幕批次格式或大小不符合限制' });
            return false;
        }

        chrome.storage.local.get(['translationProvider', 'apiKeys', 'geminiApiKey'], async (result) => {
            const provider = result.translationProvider || 'gemini';
            const apiKeys = result.apiKeys || {};

            // 相容舊版資料：舊版只有單一 geminiApiKey 欄位，尚未搬移到 apiKeys 時自動沿用。
            // apiKeys 已有 gemini 欄位但為空，代表使用者主動清除，不可再退回舊金鑰。
            let apiKey = apiKeys[provider];
            if (provider === 'gemini' && !('gemini' in apiKeys) && result.geminiApiKey) {
                apiKey = result.geminiApiKey;
            }

            if (!apiKey) {
                sendResponse({ success: false, error: `尚未設定 ${PROVIDER_LABELS[provider] || provider} 的 API Key` });
                return;
            }

            try {
                // 將幾百行的字幕切成小區塊 (每 100 行一批)，避免一次塞太多導致伺服器拒絕
                const chunkSize = 100;
                let allTranslated = [];

                for (let i = 0; i < texts.length; i += chunkSize) {
                    const chunk = texts.slice(i, i + chunkSize);
                    debugLog(`[YT Bilingual Subtitles] (${provider}) Translating chunk ${i / chunkSize + 1}...`);
                    const translatedChunk = await translateChunkWithRetry(chunk, provider, apiKey);
                    allTranslated = allTranslated.concat(translatedChunk);
                }

                sendResponse({ success: true, texts: allTranslated });

            } catch (error) {
                console.error(`[YT Bilingual Subtitles] (${provider}) Translation error:`, error);
                sendResponse({ success: false, error: error.toString() });
            }
        });

        return true;
    }
});

// 清掉 1.4 以前自動挑選模型所留下的快取
chrome.runtime.onInstalled.addListener(() => {
    chrome.storage.local.remove(['cachedModelName', 'cachedModelNameV2']);
});

// 建立翻譯用的提示詞（所有引擎共用同一套 prompt）
function buildTranslationPrompt(chunk) {
    const chunkObj = {};
    chunk.forEach((text, idx) => {
        chunkObj[idx] = text;
    });

    return `You are a professional translator for Taiwan, specializing in Korean-to-Chinese and Japanese-to-Chinese translation.
The values of the following JSON object are subtitle lines from a YouTube video. Each line will be in either Korean or Japanese (you do not need to know which in advance — detect it per line).
Translate the values of the following JSON object into Traditional Chinese (zh-TW).
RULES:
1. Return ONLY a valid JSON object.
2. The returned JSON MUST have the EXACT SAME KEYS (0, 1, 2...) as the input JSON. Do not omit or add any keys.
3. Automatically detect whether each line is Korean or Japanese, and translate it naturally according to context.

Input JSON:
${JSON.stringify(chunkObj, null, 2)}`;
}

// 從 AI 回傳的物件取出每一行翻譯。缺漏過多時丟出錯誤以觸發自動重試，
// 避免把原文當成翻譯成功；只缺少量幾行時才以原文代替。
function extractTranslations(parsedObj, chunk) {
    let source = parsedObj;
    // 有些回應會多包一層，例如 {"translations": {"0": "..."}}
    if (source && typeof source === 'object' && !('0' in source)) {
        const values = Object.values(source);
        if (values.length === 1 && values[0] && typeof values[0] === 'object') source = values[0];
    }

    let missingCount = 0;
    const lines = chunk.map((original, idx) => {
        const translated = source ? source[String(idx)] : undefined;
        if (typeof translated === 'string' && translated.trim()) return translated;
        missingCount++;
        return original;
    });

    if (missingCount > Math.floor(chunk.length * MAX_MISSING_LINE_RATIO)) {
        throw new Error(`AI 回傳的翻譯缺少 ${missingCount}/${chunk.length} 行`);
    }
    return lines;
}

// 依照指定引擎、帶自動重試地翻譯一個區塊，回傳翻譯後的字串陣列
async function translateChunkWithRetry(chunk, provider, apiKey, retries = 3) {
    const prompt = buildTranslationPrompt(chunk);

    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            let responseText;

            if (provider === 'gemini') {
                responseText = await callGemini(apiKey, prompt);
            } else if (OPENAI_COMPATIBLE_CONFIG[provider]) {
                responseText = await callOpenAICompatible(provider, apiKey, prompt, chunk.length);
            } else {
                throw new Error(`未知的翻譯引擎: ${provider}`);
            }

            let parsedObj;
            try {
                parsedObj = JSON.parse(responseText);
            } catch (e) {
                const cleanText = responseText.replace(/```json/g, '').replace(/```/g, '').trim();
                parsedObj = JSON.parse(cleanText);
            }

            return extractTranslations(parsedObj, chunk);

        } catch (err) {
            if (attempt === retries) throw err;
            debugLog(`[YT Bilingual Subtitles] (${provider}) Error, retrying in 2 seconds... (Attempt ${attempt}):`, err.message || err);
            await new Promise(r => setTimeout(r, 2000));
        }
    }
}

// ===== Gemini =====
async function callGemini(apiKey, prompt) {
    // 備援模型連同它所取代的固定模型一起記錄；日後更換 GEMINI_MODEL 時，舊的備援會自動失效
    const { geminiFallback } = await chrome.storage.local.get(['geminiFallback']);
    const savedFallback = geminiFallback && geminiFallback.replaces === GEMINI_MODEL ? geminiFallback.model : null;
    const currentModel = savedFallback || GEMINI_MODEL;

    try {
        return await requestGemini(currentModel, apiKey, prompt);
    } catch (error) {
        if (!error.modelUnavailable) throw error;

        debugLog("[YT Bilingual Subtitles] Gemini model unavailable, looking for a fallback:", currentModel);
        const candidates = await findGeminiFallbacks(apiKey, [GEMINI_MODEL, currentModel]);
        for (const model of candidates) {
            try {
                const text = await requestGemini(model, apiKey, prompt);
                // 確定能用才記住，下次直接使用
                chrome.storage.local.set({ geminiFallback: { replaces: GEMINI_MODEL, model } });
                debugLog("[YT Bilingual Subtitles] Using fallback Gemini model:", model);
                return text;
            } catch (fallbackError) {
                // 清單上的模型不一定開放給每個帳戶，不能用就試下一個
                if (!fallbackError.modelUnavailable) throw fallbackError;
            }
        }
        throw error;
    }
}

// 列出可替代的模型：先試最新的兩個 flash-lite，再試官方的 latest 別名，最後才是較貴的 flash。
// 只接受「gemini-版本-flash(-lite)」這種正式名稱，排除實驗版以及圖片、語音等其他用途的模型。
async function findGeminiFallbacks(apiKey, excludedModels) {
    const data = await fetchJsonWithTimeout(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=${apiKey}`);
    const names = (data.models || [])
        .filter(m => m.supportedGenerationMethods && m.supportedGenerationMethods.includes('generateContent'))
        .map(m => m.name);
    const newestFirst = (pattern) => names
        .filter(name => pattern.test(name))
        .sort((a, b) => parseFloat(b.match(pattern)[1]) - parseFloat(a.match(pattern)[1]));

    return [
        ...newestFirst(/^models\/gemini-(\d+(?:\.\d+)?)-flash-lite$/).filter(name => !excludedModels.includes(name)).slice(0, 2),
        'models/gemini-flash-lite-latest',
        ...newestFirst(/^models\/gemini-(\d+(?:\.\d+)?)-flash$/).slice(0, 1)
    ].filter(name => !excludedModels.includes(name));
}

async function requestGemini(modelName, apiKey, prompt) {
    const data = await fetchJsonWithTimeout(`https://generativelanguage.googleapis.com/v1beta/${modelName}:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json" }
        })
    });

    if (data.error) {
        const error = new Error(data.error.message || JSON.stringify(data.error));
        // 模型停用或不開放給此帳戶時會回 404；Key 錯誤、額度用盡等其他錯誤不可觸發換模型
        error.modelUnavailable = data.error.code === 404 || data.error.status === 'NOT_FOUND';
        throw error;
    }
    if (!data.candidates || !data.candidates[0] || !data.candidates[0].content) {
        throw new Error('Gemini 回應格式異常: ' + JSON.stringify(data));
    }

    return data.candidates[0].content.parts[0].text;
}

// 字幕翻譯不需要推理過程，兩家都明確關閉思考，以降低延遲與額外 token 消耗。
const DEEPSEEK_OPTIONS = {
    response_format: { type: 'json_object' },
    temperature: 0.3,
    thinking: { type: 'disabled' }
};

// OpenAI 用 JSON Schema 規定每一行都必須有翻譯，避免漏行。
// 不帶 temperature：官方沒有保證 gpt-6-luna 接受自訂值。
function openAIOptions(lineCount) {
    const keys = Array.from({ length: lineCount }, (_, idx) => String(idx));
    return {
        reasoning_effort: 'none',
        response_format: {
            type: 'json_schema',
            json_schema: {
                name: 'subtitle_translations',
                strict: true,
                schema: {
                    type: 'object',
                    properties: Object.fromEntries(keys.map(key => [key, { type: 'string' }])),
                    required: keys,
                    additionalProperties: false
                }
            }
        }
    };
}

// ===== OpenAI / DeepSeek（共用 OpenAI 相容的 Chat Completions 格式） =====
async function callOpenAICompatible(provider, apiKey, prompt, lineCount) {
    const config = OPENAI_COMPATIBLE_CONFIG[provider];

    const data = await fetchJsonWithTimeout(config.endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            model: config.model,
            messages: [{ role: 'user', content: prompt }],
            ...(provider === 'openai' ? openAIOptions(lineCount) : DEEPSEEK_OPTIONS)
        })
    });

    if (data.error) {
        const msg = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
        throw new Error(msg);
    }
    if (!data.choices || !data.choices[0] || !data.choices[0].message) {
        throw new Error(`${PROVIDER_LABELS[provider]} 回應格式異常: ` + JSON.stringify(data));
    }

    return data.choices[0].message.content;
}
