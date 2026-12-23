// 公開版預設關閉詳細 log，避免洗版使用者的 Console。除錯時可手動改成 true。
const DEBUG_MODE = false;
function debugLog(...args) {
    if (DEBUG_MODE) console.log(...args);
}

// 目前支援攔截並翻譯的原始字幕語言：韓文、日文。
// 之後要加入新語言，只需要在這個陣列加上對應的語言代碼即可。
const SUPPORTED_SOURCE_LANGS = ['ko', 'ja'];

// 語言代碼有時會帶地區後綴（例如 ja-JP），所以用「開頭比對」而不是完全相等
function isSupportedLang(lang) {
    return SUPPORTED_SOURCE_LANGS.some(code => lang === code || lang.startsWith(code + '-'));
}

// 判斷這個請求是不是我們要攔截的 YouTube timedtext 字幕請求
// （路徑包含 /api/timedtext，且 lang 參數是我們支援的語言之一）
function isSupportedSubtitleUrl(url) {
    if (!url || !url.includes('/api/timedtext')) return false;
    try {
        const parsed = new URL(url, location.href);
        // 帶 tlang 的是 YouTube 自動翻譯後的譯文，不是日/韓原文，不需要再翻譯
        if (parsed.searchParams.get('tlang')) return false;
        return isSupportedLang(parsed.searchParams.get('lang') || '');
    } catch (e) {
        // URL 解析失敗時，退回用字串比對，避免漏掉攔截
        return !url.includes('tlang=') && SUPPORTED_SOURCE_LANGS.some(code => url.includes(`lang=${code}`));
    }
}

// ===== 回報 YouTube 字幕狀態 =====
// 關閉 CC 或改選其他語言時不會有日/韓字幕請求，只能向播放器詢問目前選用的字幕軌。
const CAPTION_STATE_POLL_MS = 500;
let lastCaptionSupported = null;

// 選出看得見的播放器（與 content.js 的 getActivePlayer 規則相同）
function getActivePlayer() {
    const players = Array.from(document.querySelectorAll('.html5-video-player')).filter(player =>
        player.offsetWidth > 0 && !player.closest('ytd-video-preview'));
    const preferredId = location.pathname.startsWith('/shorts/') ? 'shorts-player' : 'movie_player';
    return players.find(player => player.id === preferredId) || players[0] || null;
}

// true：正在顯示日/韓原文字幕；false：CC 已關閉、其他語言或自動翻譯；
// null：無法判斷（例如廣告播放中），此時維持原狀態。
function readCaptionSupported() {
    try {
        const player = getActivePlayer();
        if (player && player.classList.contains('ad-showing')) return null;
        const track = player && player.getOption && player.getOption('captions', 'track');
        if (!track || typeof track !== 'object') return null;
        return !!track.languageCode && isSupportedLang(track.languageCode) && !track.translationLanguage;
    } catch (e) {
        return null;
    }
}

function postCaptionState(force) {
    const supported = readCaptionSupported();
    if (supported === null || (!force && supported === lastCaptionSupported)) return;
    lastCaptionSupported = supported;
    window.postMessage({ type: 'YT_CAPTION_STATE', supported: supported }, location.origin);
}

// 回報播放器目前的影片 ID。迷你播放器所在頁面的網址沒有影片 ID，content.js 需要靠它判斷字幕歸屬。
// 連續兩次讀到相同結果才回報，避免廣告切換瞬間的過渡值；網址改變時也會重新回報。
let lastPlayerVideoKey = '';
let pendingPlayerVideoKey = '';

function postPlayerVideo(force) {
    let videoId = '';
    try {
        const player = getActivePlayer();
        if (!player || !player.getVideoData || player.classList.contains('ad-showing')) return;
        videoId = player.getVideoData().video_id || '';
    } catch (e) {
        return;
    }
    if (!videoId) return;

    const key = `${videoId}|${location.pathname}${location.search}`;
    const isStable = key === pendingPlayerVideoKey;
    pendingPlayerVideoKey = key;
    if (!force && (!isStable || key === lastPlayerVideoKey)) return;
    lastPlayerVideoKey = key;
    window.postMessage({ type: 'YT_PLAYER_VIDEO', videoId: videoId }, location.origin);
}

setInterval(() => {
    postCaptionState(false);
    postPlayerVideo(false);
}, CAPTION_STATE_POLL_MS);

window.addEventListener('message', event => {
    if (event.source === window && event.data && event.data.type === 'YT_CAPTION_STATE_REQUEST') {
        postCaptionState(true);
        postPlayerVideo(true);
    }
});

debugLog("[YT Bilingual Subtitles] Inject script loaded. Hooking fetch and XHR...");

// Hook Fetch
const originalFetch = window.fetch;
window.fetch = async function(...args) {
    const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');

    // 檢查是否為 YouTube 下載字幕的請求，且語言是我們支援的來源語言（韓文/日文）
    if (isSupportedSubtitleUrl(url)) {
        debugLog("[YT Bilingual Subtitles] Intercepted timedtext fetch:", url);
        try {
            const response = await originalFetch.apply(this, args);
            // 複製一份回應，以免破壞原本網頁的讀取
            const clone = response.clone();
            clone.json().then(data => {
                // 將拿到的字幕整包丟給 content.js
                window.postMessage({
                    type: 'YT_SUBTITLE_INTERCEPT',
                    data: data,
                    url: url
                }, '*');
                postCaptionState(true);
            }).catch(err => console.error("Error parsing intercepted JSON:", err));
            return response;
        } catch (e) {
            return originalFetch.apply(this, args);
        }
    }
    return originalFetch.apply(this, args);
};

// Hook XHR (以防 YouTube 退回使用 XMLHttpRequest)
const originalXhrOpen = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    this._url = url;
    return originalXhrOpen.call(this, method, url, ...rest);
};

const originalXhrSend = XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.send = function(...args) {
    this.addEventListener('load', function() {
        if (isSupportedSubtitleUrl(this._url)) {
            debugLog("[YT Bilingual Subtitles] Intercepted timedtext XHR:", this._url);
            try {
                const data = JSON.parse(this.responseText);
                window.postMessage({
                    type: 'YT_SUBTITLE_INTERCEPT',
                    data: data,
                    url: this._url
                }, '*');
                postCaptionState(true);
            } catch(e) {}
        }
    });
    return originalXhrSend.apply(this, args);
};
