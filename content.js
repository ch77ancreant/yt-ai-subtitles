// 公開版預設關閉詳細 log，避免洗版使用者的 Console。除錯時可手動改成 true。
const DEBUG_MODE = false;
function debugLog(...args) {
    if (DEBUG_MODE) console.log(...args);
}

debugLog("[YT Bilingual Subtitles] Content script loaded. Awaiting timedtext intercepts...");

let captionContainer = null;
let isEnabled = true;

// ===== 分段翻譯排程設定 =====
// 依「字幕行數」切段而不是依影片時長：翻譯等待時間取決於送給 LLM 的行數，
// 與影片長短無關，固定行數能讓長影片與短影片都有一致的等待體驗。
const FIRST_SEGMENT_LINES = 20;        // 首段特別小，讓第一次翻譯最快完成、影片盡早恢復播放
const SEGMENT_LINES = 50;              // 其後每段的行數（低於 background.js 的 100 行批次上限，一次 API 呼叫即可翻完）
const PREFETCH_AHEAD = 2;             // 播放中持續預先翻譯領先幾段
const MAX_CONCURRENT_TRANSLATIONS = 2; // 同時最多幾段在翻譯中，避免一次打太多 API 請求
const FIRST_SEGMENT_MAX_PAUSE_MS = 30000; // 即使翻譯服務卡住，也不能讓影片無限期停在暫停狀態
const VIDEO_METADATA_WAIT_MS = 10000;     // metadata 異常或直播 duration=Infinity 時的最長等待時間
const CONTEXT_INVALID_MESSAGE_MS = 10000; // 「請重新整理頁面」提示的顯示時間
const MINIPLAYER_CHECK_DELAY_MS = 1000;   // 換頁後等待迷你播放器出現的時間
const MAX_INTERCEPT_EVENTS = 20000;       // 防止頁面訊息塞入異常巨量資料
const MAX_INTERCEPT_TEXT_CHARS = 2000000;

let subtitlesData = [];   // { startMs, endMs, original, chinese } 整部影片的字幕（original 可能是韓文或日文）
let segments = [];        // { startMs, endMs, lineIndices: [], status: 'pending'|'loading'|'done'|'failed' }
let timeUpdateTimer = null;
let currentActiveSubtitle = null;  // 目前顯示中的字幕行索引（以逗號串接），沒有字幕時為 null
let loadingShown = false;
let activeTranslationCount = 0;
let translationQueue = [];
let pendingFirstSegmentVideo = null; // 等待第一段翻完才恢復播放的 video 元素
let pendingFirstSegmentResumeTimer = null;
let lastKnownSegmentForUser = -1;    // 用於偵測使用者是否切換到新的段落（含 seek）
let contextInvalidWarned = false;    // 避免重複印出 extension context invalidated 警告
let failedShown = false;             // 目前是否已顯示「翻譯失敗」提示
let failedSegIdxShown = -1;          // 目前顯示失敗提示的段落索引（用來判斷要不要重畫）
let subtitleGeneration = 0;          // 每次換字幕軌遞增，讓舊的非同步回應無法污染新影片
let lastTrackSignature = '';
let captionTrackSupported = true;    // YouTube 播放器目前是否正在顯示日/韓「原文」字幕（由 inject.js 回報）
let trackedVideo = null;             // 時間軸監控目前對應的 video 元素
let settingsVersion = 0;             // 金鑰或翻譯引擎每次變更時遞增，用來辨識用舊設定送出的請求

// 是否應該顯示雙語字幕並進行翻譯
function isActive() {
    return isEnabled && captionTrackSupported && !contextInvalidWarned;
}

// YouTube 會在頁面上同時保留多個播放器（一般影片、Shorts、懸停預覽），
// 只能選「看得見」的那一個，否則字幕會畫在隱藏的播放器裡。
function getActivePlayer() {
    const players = Array.from(document.querySelectorAll('.html5-video-player')).filter(player =>
        player.offsetWidth > 0 && !player.closest('ytd-video-preview') && player.querySelector('video'));
    const preferredId = location.pathname.startsWith('/shorts/') ? 'shorts-player' : 'movie_player';
    return players.find(player => player.id === preferredId) || players[0] || null;
}

// 廣告與正片共用同一個播放器，廣告期間的播放時間與正片字幕無關
function isAdShowing() {
    const player = getActivePlayer();
    return !!player && player.classList.contains('ad-showing');
}

function getActiveVideo() {
    const player = getActivePlayer();
    return player ? player.querySelector('video') : null;
}

// 只有雙語字幕真的在運作時才隱藏 YouTube 原生字幕，其他語言的影片不受影響
function updateNativeCaptionVisibility() {
    document.body.classList.toggle('yt-bilingual-active', isActive() && segments.length > 0);
}

// 隱藏字幕容器並重置顯示旗標，讓計時器下次會重新畫出目前該顯示的內容
function hideCaptions() {
    currentActiveSubtitle = null;
    loadingShown = false;
    failedShown = false;
    failedSegIdxShown = -1;
    if (captionContainer) {
        captionContainer.classList.remove('loading', 'failed');
        captionContainer.classList.add('hidden');
    }
}

// ===== 字幕顯示設定 =====
// 背板樣式固定為「淡化條紋」（低透明度、不擋畫面），已直接寫在 styles.css 的基本樣式中
let displayMode = 'bilingual';   // 'bilingual'（原文+中文）｜'chineseOnly'（只顯示中文）

// 檢查擴充功能的 background 連線是否還有效。
// 當使用者在 chrome://extensions 重新載入此擴充功能、但 YouTube 分頁沒有重新整理時，
// 舊的 content script 仍會繼續執行，但 chrome.runtime 會變成 undefined，
// 此時不應再嘗試呼叫 chrome.runtime.sendMessage，否則會在 Console 噴出例外。
function isExtensionContextValid() {
    try {
        return !!(chrome && chrome.runtime && chrome.runtime.id);
    } catch (e) {
        return false;
    }
}

// 擴充功能連線失效時，停止所有計時器並提示使用者重新整理頁面
function handleExtensionContextInvalidated() {
    clearInterval(timeUpdateTimer);
    resumePendingFirstSegmentPlayback();
    if (contextInvalidWarned) return;

    const wasShowing = isActive() && segments.length > 0;
    contextInvalidWarned = true;
    console.warn("[YT Bilingual Subtitles] 偵測到擴充功能已被重新載入，請重新整理此頁面以繼續使用雙語字幕。");

    // 清掉停住的舊字幕並還原 YouTube 原生字幕
    hideCaptions();
    updateNativeCaptionVisibility();
    if (wasShowing) {
        renderStatusMessage('擴充功能已更新，請重新整理頁面');
        setTimeout(hideCaptions, CONTEXT_INVALID_MESSAGE_MS);
    }
}

// 取消「等待首段翻譯」的狀態，回傳原本被暫停的影片（不會恢復播放）
function cancelPendingFirstSegment() {
    clearTimeout(pendingFirstSegmentResumeTimer);
    pendingFirstSegmentResumeTimer = null;

    const video = pendingFirstSegmentVideo;
    pendingFirstSegmentVideo = null;
    if (video) video.removeEventListener('play', handlePlayWhilePending);
    return video;
}

// 等待期間使用者自己按了播放：之後播放或暫停都由使用者決定，不再自動恢復播放。
// 檢查 paused 是為了略過「我們暫停之前就已排入」的 play 事件。
function handlePlayWhilePending(event) {
    if (!event.currentTarget.paused) cancelPendingFirstSegment();
}

// 只恢復由本擴充功能為了等待首段翻譯而暫停的影片。
function resumePendingFirstSegmentPlayback() {
    const video = cancelPendingFirstSegment();
    if (video && video.paused) {
        video.play().catch(() => {});
    }
}

function pauseForFirstSegment(video, generation) {
    cancelPendingFirstSegment();
    video.pause();
    pendingFirstSegmentVideo = video;
    video.addEventListener('play', handlePlayWhilePending);
    pendingFirstSegmentResumeTimer = setTimeout(() => {
        if (generation === subtitleGeneration && pendingFirstSegmentVideo === video) {
            resumePendingFirstSegmentPlayback();
        }
    }, FIRST_SEGMENT_MAX_PAUSE_MS);
}

// 監聽來自 Popup 的設定變更
chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace !== 'local') return;

    if (changes.isEnabled !== undefined) {
        isEnabled = changes.isEnabled.newValue;
        debugLog("[YT Bilingual Subtitles] Toggle state changed to:", isEnabled);
        // 開關打開時若字幕資料其實已經攔截到了，會直接啟動排程，不需要使用者再切一次 YT 的字幕按鈕
        applyActiveState(false);
    }

    if (changes.apiKeys !== undefined || changes.translationProvider !== undefined) {
        settingsVersion++;
        retryFailedSegments();
    }

    if (changes.displayMode !== undefined) {
        displayMode = changes.displayMode.newValue || 'bilingual';
        applyDisplaySettings();
    }
});

// 依目前的 displayMode 設定，套用對應的 CSS class 到字幕容器上
function applyDisplaySettings() {
    if (!captionContainer) return;

    captionContainer.classList.toggle('chinese-only', displayMode === 'chineseOnly');
}

// 依目前狀態（開關、YouTube 字幕軌）啟動或暫停雙語字幕
function applyActiveState(pauseForTranslation) {
    if (isActive()) {
        activateBilingualCaptions(pauseForTranslation);
    } else {
        // 已送出的請求讓它完成並保留結果，重新啟動時就不必再付費翻一次
        clearInterval(timeUpdateTimer);
        translationQueue = [];
        hideCaptions();
        // 若影片正在等待首段翻譯，應立即恢復播放，不必等 API 回應或逾時
        resumePendingFirstSegmentPlayback();
    }
    updateNativeCaptionVisibility();
}

// 啟動雙語字幕；若排程已經建立過，只需要重新啟動時間軸監控並確保預先翻譯
function activateBilingualCaptions(pauseForTranslation) {
    if (subtitlesData.length === 0) return; // 還沒攔截到任何字幕資料，等 handleNewSubtitleTrack 處理即可

    if (segments.length === 0) {
        startSchedule(pauseForTranslation);
        return;
    }

    const video = getActiveVideo() || trackedVideo;
    if (!video) return;
    startTimeTracker(video);
    ensurePrefetch(getSegmentIndexForTime(video.currentTime * 1000));
}

// 建立分段排程，並從「目前播放位置」所在的段落開始翻譯
function startSchedule(pauseForTranslation) {
    const generation = subtitleGeneration;
    waitForVideoDuration((video, durationMs) => {
        if (generation !== subtitleGeneration || !isActive() || segments.length > 0) return;
        buildSegments(durationMs);
        updateNativeCaptionVisibility();
        startTimeTracker(video);

        const segIdx = getSegmentIndexForTime(video.currentTime * 1000);
        lastKnownSegmentForUser = segIdx;

        // 目前段落翻譯完成前先暫停播放，避免使用者看不到翻譯結果
        if (pauseForTranslation && !video.paused) {
            pauseForFirstSegment(video, generation);
        }

        requestSegmentTranslation(segIdx, () => {
            if (generation !== subtitleGeneration) return;
            if (pendingFirstSegmentVideo === video) resumePendingFirstSegmentPlayback();
        });
        ensurePrefetch(segIdx);
    });
}

// 金鑰或翻譯引擎變更後，讓先前失敗的段落自動重新翻譯
function retryFailedSegments() {
    segments.forEach(seg => {
        if (seg.status === 'failed') {
            seg.status = 'pending';
            seg.errorMessage = null;
        }
    });
    failedShown = false;
    failedSegIdxShown = -1;
    loadingShown = false;
    if (trackedVideo && segments.length > 0) {
        ensurePrefetch(getSegmentIndexForTime(trackedVideo.currentTime * 1000));
    }
}

// 確保字幕容器存在，並且位於目前看得見的播放器裡（切換到 Shorts 時會跟著移過去）
function ensureCaptionContainer() {
    const player = getActivePlayer();
    if (!player) return;

    if (captionContainer) {
        if (captionContainer.parentElement !== player) player.appendChild(captionContainer);
        return;
    }

    debugLog("[YT Bilingual Subtitles] Creating custom caption container...");
    captionContainer = document.createElement('div');
    captionContainer.className = 'custom-dual-captions hidden';

    const originalRow = document.createElement('div');
    originalRow.className = 'caption-original';

    const chineseRow = document.createElement('div');
    chineseRow.className = 'caption-chinese';

    captionContainer.appendChild(originalRow);
    captionContainer.appendChild(chineseRow);

    player.appendChild(captionContainer);

    // 容器剛建立時，立即套用目前的顯示內容/背板樣式設定
    applyDisplaySettings();
}

// 更新畫面上的雙語字幕
function updateCustomCaptions(original, chinese) {
    ensureCaptionContainer();
    if (!captionContainer) return;

    if (!original || !isActive()) {
        captionContainer.classList.remove('loading', 'failed');
        captionContainer.classList.add('hidden');
        return;
    }

    captionContainer.classList.remove('loading', 'failed');
    const originalRow = captionContainer.querySelector('.caption-original');
    const chineseRow = captionContainer.querySelector('.caption-chinese');

    originalRow.textContent = original;
    chineseRow.textContent = chinese || '';

    captionContainer.classList.remove('hidden');
}

// 顯示「翻譯中」載入提示（當播放進度超前於翻譯進度時）
function showLoadingIndicator(message) {
    if (!isActive()) return;
    renderStatusMessage(message || '雙語字幕翻譯中...');
}

// 在字幕區顯示一行狀態文字
function renderStatusMessage(message) {
    ensureCaptionContainer();
    if (!captionContainer) return;

    captionContainer.querySelector('.caption-original').textContent = '';
    captionContainer.querySelector('.caption-chinese').textContent = message;

    captionContainer.classList.remove('failed');
    captionContainer.classList.add('loading');
    captionContainer.classList.remove('hidden');
}

// 顯示「翻譯失敗」提示，並附上重試按鈕，讓使用者可以直接點擊重新翻譯該段
function showFailedIndicator(message, segIdx) {
    ensureCaptionContainer();
    if (!captionContainer || !isActive()) return;

    captionContainer.classList.remove('loading');
    captionContainer.classList.add('failed');
    captionContainer.classList.remove('hidden');

    const originalRow = captionContainer.querySelector('.caption-original');
    const chineseRow = captionContainer.querySelector('.caption-chinese');

    originalRow.textContent = '';
    chineseRow.innerHTML = '';

    const msgSpan = document.createElement('span');
    msgSpan.textContent = `翻譯失敗：${message}`;
    chineseRow.appendChild(msgSpan);

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'retry-btn';
    retryBtn.textContent = '重試';
    retryBtn.onclick = (e) => {
        e.stopPropagation();
        retrySegment(segIdx);
    };
    chineseRow.appendChild(retryBtn);
}

// 使用者點擊「重試」按鈕：重置該段狀態並重新插隊翻譯
function retrySegment(segIdx) {
    const seg = segments[segIdx];
    if (!seg) return;
    seg.status = 'pending';
    seg.errorMessage = null;
    failedShown = false;
    failedSegIdxShown = -1;
    loadingShown = false;
    prioritizeSegment(segIdx);
}

function parseSupportedTimedTextUrl(sourceUrl) {
    try {
        const parsed = new URL(sourceUrl, location.href);
        const hostname = parsed.hostname.toLowerCase();
        const lang = parsed.searchParams.get('lang') || '';
        const isYouTubeHost = hostname === 'youtube.com' || hostname.endsWith('.youtube.com');
        const isSupportedLang = ['ja', 'ko'].some(code => lang === code || lang.startsWith(code + '-'));
        // 帶 tlang 的是 YouTube 自動翻譯後的譯文，不是日/韓原文，不需要再翻譯
        const isOriginalText = !parsed.searchParams.get('tlang');
        return parsed.protocol === 'https:' && isYouTubeHost && parsed.pathname.includes('/api/timedtext') && isSupportedLang && isOriginalText
            ? parsed
            : null;
    } catch (e) {
        return null;
    }
}

function isValidSubtitleIntercept(data, sourceUrl) {
    const parsedUrl = parseSupportedTimedTextUrl(sourceUrl);
    if (!parsedUrl || !data || !Array.isArray(data.events) || data.events.length > MAX_INTERCEPT_EVENTS) {
        return false;
    }

    // SPA 換頁時，新影片的字幕請求可能比網址更新更早抵達，因此不能要求它此刻就等於網址的 v。
    // 仍驗證 YouTube video ID 的固定格式，排除任意字串。
    const requestedVideoId = parsedUrl.searchParams.get('v') || '';
    if (requestedVideoId && !/^[A-Za-z0-9_-]{11}$/.test(requestedVideoId)) return false;

    let totalChars = 0;
    for (const event of data.events) {
        if (!event || typeof event !== 'object') return false;
        if (event.tStartMs !== undefined && !Number.isFinite(Number(event.tStartMs))) return false;
        if (event.segs !== undefined && !Array.isArray(event.segs)) return false;
        for (const seg of event.segs || []) {
            if (!seg || typeof seg !== 'object') return false;
            if (seg.utf8 === undefined) continue; // 沒有文字的片段略過即可，不必放棄整份字幕
            if (typeof seg.utf8 !== 'string') return false;
            totalChars += seg.utf8.length;
            if (totalChars > MAX_INTERCEPT_TEXT_CHARS) return false;
        }
    }
    return true;
}

function createTrackSignature(data, sourceUrl) {
    const parsed = parseSupportedTimedTextUrl(sourceUrl);
    const identity = parsed
        ? ['v', 'lang', 'kind', 'name', 'tlang'].map(key => parsed.searchParams.get(key) || '').join('|')
        : '';
    let hash = 2166136261;
    for (const event of data.events) {
        const value = `${event.tStartMs || 0}:${(event.segs || []).map(seg => seg.utf8).join('')}`;
        for (let i = 0; i < value.length; i++) {
            hash ^= value.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
    }
    return `${identity}|${data.events.length}|${hash >>> 0}`;
}

// 接收 inject.js 攔截到的字幕檔。MAIN world 的頁面訊息屬於不可信輸入，必須先限制來源與大小。
window.addEventListener('message', function(event) {
    if (event.source === window && event.origin === location.origin &&
        event.data && event.data.type === 'YT_SUBTITLE_INTERCEPT' &&
        isValidSubtitleIntercept(event.data.data, event.data.url)) {
        debugLog("[YT Bilingual Subtitles] Received full subtitle track!");
        receiveSubtitleTrack(event.data.data, event.data.url);
    }
});

let deferredTrack = null; // 不屬於目前影片的字幕 { videoId, data, url }，等換頁完成後再判斷是否使用
let playerVideoId = '';   // 播放器目前的影片 ID（由 inject.js 回報），網址沒有影片 ID 時使用

// 目前應該顯示哪一部影片的字幕
function getExpectedVideoId() {
    return getCurrentVideoId() || playerVideoId;
}

// 只處理屬於目前影片的字幕。廣告與懸停預覽也會下載自己的字幕，不能拿來翻譯；
// 但 SPA 換頁時新影片的字幕可能比網址更早到，因此先保留最近一份，不直接丟棄。
function receiveSubtitleTrack(data, sourceUrl) {
    const parsed = parseSupportedTimedTextUrl(sourceUrl);
    const videoId = parsed ? parsed.searchParams.get('v') || '' : '';
    if (videoId && videoId !== getExpectedVideoId()) {
        deferredTrack = { videoId, data, url: sourceUrl };
        return;
    }
    handleNewSubtitleTrack(data, sourceUrl);
}

function processDeferredTrack() {
    if (!deferredTrack || deferredTrack.videoId !== getExpectedVideoId()) return;
    const track = deferredTrack;
    deferredTrack = null;
    handleNewSubtitleTrack(track.data, track.url);
}

// 接收 inject.js 回報的「播放器目前影片」
window.addEventListener('message', function(event) {
    if (event.source !== window || event.origin !== location.origin ||
        !event.data || event.data.type !== 'YT_PLAYER_VIDEO' ||
        typeof event.data.videoId !== 'string') return;

    playerVideoId = event.data.videoId;
    // 迷你播放器換到下一部影片時不會換頁，要在這裡清掉上一部的字幕
    if (!getCurrentVideoId() && trackVideoId && trackVideoId !== playerVideoId) resetSubtitleState();
    processDeferredTrack();
});

// 接收 inject.js 回報的 YouTube 字幕狀態：關閉 CC、改選其他語言或自動翻譯時，雙語字幕要跟著停止
window.addEventListener('message', function(event) {
    if (event.source !== window || event.origin !== location.origin ||
        !event.data || event.data.type !== 'YT_CAPTION_STATE' ||
        typeof event.data.supported !== 'boolean' ||
        event.data.supported === captionTrackSupported) return;

    captionTrackSupported = event.data.supported;
    applyActiveState(true);
});

// ===== SPA 換頁處理 =====
// YouTube 切換影片不會重新載入頁面，若新影片沒有韓/日字幕（不會觸發新的攔截與重置），
// 舊影片的字幕資料會殘留並照時間軸顯示在新影片上。因此在導頁完成時主動清空狀態。
let trackVideoId = ''; // 目前字幕資料所屬的影片 ID（取自 timedtext 請求的 v 參數）

function getCurrentVideoId() {
    const pathMatch = location.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]+)/);
    if (pathMatch) return pathMatch[1];
    return new URLSearchParams(location.search).get('v') || '';
}

window.addEventListener('yt-navigate-finish', () => {
    const videoId = getCurrentVideoId();
    // 新影片的字幕若已搶先一步被攔截到（屬於同一部影片），就不能清掉
    const isSameVideo = !!trackVideoId && trackVideoId === videoId;
    if (subtitlesData.length > 0 && !isSameVideo) {
        if (videoId) {
            resetSubtitleState();
        } else {
            // 網址沒有影片 ID 時可能是縮成了迷你播放器，但它在換頁完成後才會顯示，要稍後再判斷
            const generation = subtitleGeneration;
            setTimeout(() => {
                if (generation === subtitleGeneration) clearUnlessMiniplayer();
            }, MINIPLAYER_CHECK_DELAY_MS);
        }
    }
    processDeferredTrack();
});

// 影片仍看得見代表縮成了迷你播放器，字幕要保留；否則就是離開了影片，清空狀態
function clearUnlessMiniplayer() {
    if (getCurrentVideoId()) return;
    if (trackedVideo && trackedVideo.offsetWidth > 0) return;
    resetSubtitleState();
}

// 清空上一部影片的字幕資料與排程狀態，並隱藏字幕容器
function resetSubtitleState() {
    debugLog("[YT Bilingual Subtitles] Navigation detected, clearing stale subtitle state.");
    subtitleGeneration++;
    resumePendingFirstSegmentPlayback();
    clearInterval(timeUpdateTimer);
    subtitlesData = [];
    segments = [];
    translationQueue = [];
    activeTranslationCount = 0;
    lastKnownSegmentForUser = -1;
    trackVideoId = '';
    lastTrackSignature = '';
    hideCaptions();
    updateNativeCaptionVisibility();
}

// 解析 YouTube json3 字幕格式，並啟動分段翻譯排程
function handleNewSubtitleTrack(data, sourceUrl) {
    if (!data || !data.events) return;
    if (!isExtensionContextValid()) {
        handleExtensionContextInvalidated();
        return;
    }

    const trackSignature = createTrackSignature(data, sourceUrl);
    if (trackSignature === lastTrackSignature) {
        debugLog("[YT Bilingual Subtitles] Ignoring duplicate subtitle track intercept.");
        // 同一份字幕先前若因等不到影片而沒有啟動排程，趁這次重新啟動
        if (segments.length === 0) applyActiveState(true);
        return;
    }

    const newSubtitles = [];
    data.events.forEach(ev => {
        if (!ev.segs) return;
        const text = ev.segs.map(s => s.utf8).join('').replace(/\n/g, ' ').trim();
        // 有些字幕檔會用「同時間、同文字」的多筆資料做描邊等效果，只保留一筆
        const isDuplicate = newSubtitles.slice(-10).some(sub =>
            sub.startMs === ev.tStartMs && sub.original === text);
        if (text && !isDuplicate) {
            newSubtitles.push({
                startMs: ev.tStartMs,
                endMs: ev.tStartMs + (ev.dDurationMs || 3000),
                original: text,
                chinese: null
            });
        }
    });

    if (newSubtitles.length === 0) return;

    // 先讓舊請求失效並釋放可能被我們暫停的影片；舊回應抵達時會因 generation 不符而被忽略。
    subtitleGeneration++;
    const generation = subtitleGeneration;
    resumePendingFirstSegmentPlayback();
    lastTrackSignature = trackSignature;

    // 避免「前一句字幕的顯示視窗(預設 3 秒)蓋過下一句的開始時間」造成字幕延遲出現：
    // 把每一行字幕的結束時間裁切到「下一個不同的開始時間」之前。
    // 開始時間相同的字幕（例如兩人同時說話）不互相裁切，會一起顯示。
    let nextStartMs = Infinity;
    for (let i = newSubtitles.length - 1; i >= 0; i--) {
        if (i < newSubtitles.length - 1 && newSubtitles[i + 1].startMs !== newSubtitles[i].startMs) {
            nextStartMs = newSubtitles[i + 1].startMs;
        }
        newSubtitles[i].endMs = Math.min(newSubtitles[i].endMs, nextStartMs);
    }

    // 記下這批字幕屬於哪部影片（timedtext 請求的 v 參數），供換頁時判斷是否要清除
    try {
        trackVideoId = new URL(sourceUrl, location.href).searchParams.get('v') || '';
    } catch (e) {
        trackVideoId = '';
    }

    // 新影片或字幕重新載入時，重置所有排程狀態
    clearInterval(timeUpdateTimer);
    subtitlesData = newSubtitles;
    segments = [];
    translationQueue = [];
    activeTranslationCount = 0;
    lastKnownSegmentForUser = -1;
    hideCaptions();

    // 未啟用雙語字幕時不需要翻譯，只先保留字幕資料
    applyActiveState(true);
}

// 等待影片 metadata（duration）就緒
function waitForVideoDuration(callback) {
    let startedAt = Date.now();

    const getDurationMs = (video) => {
        if (Number.isFinite(video.duration) && video.duration > 0) return video.duration * 1000;

        // 直播常使用 Infinity；此時用可 seek 範圍或目前已知字幕的尾端作為排程邊界。
        let seekableEndMs = 0;
        if (video.seekable && video.seekable.length > 0) {
            seekableEndMs = video.seekable.end(video.seekable.length - 1) * 1000;
        }
        const lastSubtitleEndMs = subtitlesData.length > 0 ? subtitlesData[subtitlesData.length - 1].endMs : 0;
        if (video.readyState > 0 && (seekableEndMs > 0 || lastSubtitleEndMs > 0)) {
            return Math.max(seekableEndMs, lastSubtitleEndMs, (video.currentTime + 60) * 1000);
        }
        return 0;
    };

    const tryGet = () => {
        if (isAdShowing()) {
            startedAt = Date.now(); // 廣告時間不算在等待逾時內
            return false;
        }
        const video = getActiveVideo();
        const durationMs = video ? getDurationMs(video) : 0;
        if (video && durationMs > 0) {
            callback(video, durationMs);
            return true;
        }
        return false;
    };

    if (tryGet()) return;

    const video = getActiveVideo();
    let onLoadedMeta = null;
    const cleanup = () => {
        clearInterval(poll);
        if (video && onLoadedMeta) video.removeEventListener('loadedmetadata', onLoadedMeta);
    };
    const poll = setInterval(() => {
        if (!isExtensionContextValid()) {
            handleExtensionContextInvalidated();
            cleanup();
            return;
        }
        if (tryGet()) {
            cleanup();
            return;
        }
        if (Date.now() - startedAt >= VIDEO_METADATA_WAIT_MS) {
            cleanup();
            console.warn('[YT Bilingual Subtitles] 等待影片 metadata 逾時，已停止輪詢。');
        }
    }, 300);

    if (video) {
        onLoadedMeta = () => {
            if (tryGet()) {
                cleanup();
            }
        };
        video.addEventListener('loadedmetadata', onLoadedMeta);
    }
}

// 依「字幕行數」將字幕切段：首段較小以縮短起播等待，其後每段固定行數。
// 段落的時間邊界彼此相連（前一段的 endMs = 下一段的 startMs），
// 中間不留空隙，讓 getSegmentIndexForTime 在任何播放時間點都能對應到唯一一段。
function buildSegments(durationMs) {
    segments = [];
    if (subtitlesData.length === 0) return;

    // 先把字幕行的索引分組：第一組 FIRST_SEGMENT_LINES 行，其後每組 SEGMENT_LINES 行
    const groups = [];
    let pos = 0;
    while (pos < subtitlesData.length) {
        const size = (groups.length === 0) ? FIRST_SEGMENT_LINES : SEGMENT_LINES;
        const end = Math.min(pos + size, subtitlesData.length);
        const indices = [];
        for (let i = pos; i < end; i++) {
            indices.push(i);
        }
        groups.push(indices);
        pos = end;
    }

    // 依分組建立段落：每段的 endMs 取「下一組第一行的開始時間」，使段落間無縫相連
    const totalMs = Math.max(durationMs, subtitlesData[subtitlesData.length - 1].endMs);
    for (let g = 0; g < groups.length; g++) {
        segments.push({
            startMs: (g === 0) ? 0 : subtitlesData[groups[g][0]].startMs,
            endMs: (g === groups.length - 1) ? totalMs : subtitlesData[groups[g + 1][0]].startMs,
            lineIndices: groups[g],
            status: 'pending',
            errorMessage: null
        });
    }
}

// 找出某個播放時間點屬於哪一段
function getSegmentIndexForTime(currentMs) {
    for (let i = 0; i < segments.length; i++) {
        if (currentMs >= segments[i].startMs && currentMs < segments[i].endMs) return i;
    }
    return segments.length - 1;
}

// 向 background.js 請求翻譯某一段字幕，完成後把結果填回 subtitlesData
function requestSegmentTranslation(segIdx, onDone) {
    if (segIdx < 0 || segIdx >= segments.length) return;
    if (!isExtensionContextValid()) {
        handleExtensionContextInvalidated();
        return;
    }
    const seg = segments[segIdx];

    if (seg.status === 'done') {
        if (onDone) onDone();
        return;
    }
    if (seg.status === 'loading') {
        return; // 已經在翻譯中，不要重複送出
    }
    if (seg.lineIndices.length === 0) {
        seg.status = 'done';
        if (onDone) onDone();
        return;
    }

    seg.status = 'loading';
    activeTranslationCount++;
    const requestGeneration = subtitleGeneration;
    const requestSettingsVersion = settingsVersion;
    const texts = seg.lineIndices.map(idx => subtitlesData[idx].original);

    debugLog(`[YT Bilingual Subtitles] Translating segment ${segIdx + 1}/${segments.length} (${texts.length} lines)...`);

    try {
        chrome.runtime.sendMessage({ action: "translate_batch", texts }, (response) => {
        let runtimeError = null;
        try {
            runtimeError = chrome.runtime.lastError;
        } catch (e) {
            runtimeError = { message: 'Extension context invalidated' };
        }

        // 換片或換字幕軌後，舊請求只能被丟棄，不能改寫新一代的全域字幕與佇列。
        if (requestGeneration !== subtitleGeneration) return;
        activeTranslationCount = Math.max(0, activeTranslationCount - 1);

        // background 連線失敗（service worker 被回收、擴充功能被重載等）時，
        // response 會是 undefined 且 lastError 被設定；必須讀取它，否則 Chrome 會在
        // Console 印出 "Unchecked runtime.lastError" 警告
        if (runtimeError) {
            seg.status = 'failed';
            seg.errorMessage = '與擴充功能背景服務的連線中斷，請重試';
            debugLog(`[YT Bilingual Subtitles] Segment ${segIdx + 1} sendMessage failed:`, runtimeError.message);
            if (onDone) onDone();
            processTranslationQueue();
            return;
        }

        if (response && response.success && Array.isArray(response.texts) &&
            response.texts.length === seg.lineIndices.length) {
            seg.lineIndices.forEach((idx, i) => {
                subtitlesData[idx].chinese = response.texts[i];
            });
            seg.status = 'done';
            debugLog(`[YT Bilingual Subtitles] Segment ${segIdx + 1} translation completed.`);
        } else if (requestSettingsVersion !== settingsVersion) {
            // 失敗的是用舊金鑰／舊引擎送出的請求，直接用新設定重翻
            seg.status = 'pending';
            if (isActive()) queueSegmentTranslation(segIdx);
        } else {
            seg.status = 'failed';
            const responseError = response && response.success
                ? '翻譯服務回傳的字幕行數不一致'
                : response && response.error;
            seg.errorMessage = friendlyErrorMessage(responseError);
            console.error(`[YT Bilingual Subtitles] Segment ${segIdx + 1} translation failed:`, response && response.error);
        }

        if (onDone) onDone();
        // 釋出名額後，繼續處理排隊中的段落
        processTranslationQueue();
        });
    } catch (e) {
        // chrome.runtime 在呼叫瞬間失效（例如擴充功能被重新載入）
        if (requestGeneration === subtitleGeneration) {
            activeTranslationCount = Math.max(0, activeTranslationCount - 1);
            seg.status = 'pending';
        }
        handleExtensionContextInvalidated();
    }
}

// 將原始錯誤訊息轉換成簡短、使用者看得懂的中文說明，方便直接顯示在字幕區
function friendlyErrorMessage(rawError) {
    if (!rawError) return '未知錯誤';
    const msg = String(rawError).replace(/^Error:\s*/, '');
    const lower = msg.toLowerCase();

    if (lower.includes('尚未設定') || lower.includes('api key')) {
        if (lower.includes('尚未設定')) return msg; // background.js 已經給出明確訊息了，直接沿用
    }
    if (lower.includes('insufficient balance') || lower.includes('余额不足') || lower.includes('餘額不足')) {
        return 'API 帳戶餘額不足，請至該翻譯引擎官網儲值';
    }
    if (lower.includes('quota') || lower.includes('rate limit') || lower.includes('429') || lower.includes('exceeded')) {
        return 'API 額度已用盡或請求過於頻繁，請稍後再試或更換 API Key';
    }
    // Gemini 的說法是 "API key not valid"，OpenAI 是 "Incorrect API key provided"
    if (lower.includes('api key not valid') || lower.includes('incorrect api key') ||
        (lower.includes('invalid') && (lower.includes('key') || lower.includes('api')))) {
        return 'API Key 不正確，請至設定確認';
    }
    if (lower.includes('unauthorized') || lower.includes('401') || lower.includes('permission')) {
        return 'API Key 未授權或權限不足';
    }
    if (lower.includes('failed to fetch') || lower.includes('network')) {
        return '網路連線異常，無法連上翻譯伺服器';
    }

    // 沒有對應到已知類型時，截斷顯示原始錯誤內容作為備援
    return msg.length > 60 ? msg.slice(0, 60) + '...' : msg;
}

// 將某段加入待翻譯佇列（避免重複加入）
function queueSegmentTranslation(segIdx) {
    const seg = segments[segIdx];
    if (!seg || seg.status !== 'pending') return;
    if (translationQueue.includes(segIdx)) return;
    translationQueue.push(segIdx);
    processTranslationQueue();
}

// 依照同時翻譯上限，從佇列中取出段落開始翻譯
function processTranslationQueue() {
    while (translationQueue.length > 0 && activeTranslationCount < MAX_CONCURRENT_TRANSLATIONS) {
        const segIdx = translationQueue.shift();
        if (segments[segIdx] && segments[segIdx].status === 'pending') {
            requestSegmentTranslation(segIdx);
        }
    }
}

// 確保目前段落之後的 PREFETCH_AHEAD 段都已經在翻譯佇列中
function ensurePrefetch(currentSegIdx) {
    if (!isActive()) return;
    for (let i = currentSegIdx; i <= currentSegIdx + PREFETCH_AHEAD && i < segments.length; i++) {
        queueSegmentTranslation(i);
    }
}

// 使用者跳轉(seek)到尚未翻譯的段落時，插隊優先翻譯該段
function prioritizeSegment(segIdx) {
    const seg = segments[segIdx];
    if (!seg || seg.status === 'done' || seg.status === 'failed') return;
    translationQueue = translationQueue.filter(i => i !== segIdx);
    translationQueue.unshift(segIdx);
    if (seg.status !== 'loading') {
        seg.status = 'pending'; // 確保 queueSegmentTranslation 的判斷成立
    }
    processTranslationQueue();
}

// 時間軸監控引擎：精確對位影片時間，並驅動分段翻譯排程
function startTimeTracker(video) {
    clearInterval(timeUpdateTimer);
    trackedVideo = video;

    timeUpdateTimer = setInterval(() => {
        if (!isExtensionContextValid()) {
            handleExtensionContextInvalidated();
            return;
        }
        if (!video || !isActive() || subtitlesData.length === 0 || segments.length === 0) return;

        // 換頁途中字幕可能比新播放器先到；原本的播放器被隱藏後，改跟隨看得見的那一個
        if (video.offsetWidth === 0) {
            const visibleVideo = getActiveVideo();
            if (visibleVideo && visibleVideo !== video) {
                if (pendingFirstSegmentVideo === video) cancelPendingFirstSegment();
                video = visibleVideo;
                trackedVideo = visibleVideo;
                hideCaptions();
            }
        }

        if (isAdShowing()) {
            hideCaptions();
            return;
        }

        const currentTimeMs = video.currentTime * 1000;
        const segIdx = getSegmentIndexForTime(currentTimeMs);

        // 偵測使用者是否切換到新的段落（包含 seek 前進或倒退）
        if (segIdx !== lastKnownSegmentForUser) {
            lastKnownSegmentForUser = segIdx;
            if (segments[segIdx].status === 'pending' || segments[segIdx].status === 'loading') {
                prioritizeSegment(segIdx);
            }
            ensurePrefetch(segIdx);
        }

        const seg = segments[segIdx];

        if (seg.status === 'pending' || seg.status === 'loading') {
            // 該段落還沒翻譯完成，顯示載入提示
            currentActiveSubtitle = null;
            failedShown = false;
            if (!loadingShown) {
                showLoadingIndicator('雙語字幕翻譯中...');
                loadingShown = true;
            }
            return;
        }

        if (seg.status === 'failed') {
            // 該段落翻譯失敗，顯示具體錯誤原因與重試按鈕
            currentActiveSubtitle = null;
            loadingShown = false;
            if (!failedShown || failedSegIdxShown !== segIdx) {
                showFailedIndicator(seg.errorMessage || '未知錯誤', segIdx);
                failedShown = true;
                failedSegIdxShown = segIdx;
            }
            return;
        }

        loadingShown = false;
        failedShown = false;
        failedSegIdxShown = -1;

        // 尋找當前時間對應的所有字幕行（同時說話時可能不只一行；同時開始的字幕也可能被切到前一段）
        const candidates = segIdx > 0
            ? segments[segIdx - 1].lineIndices.concat(seg.lineIndices)
            : seg.lineIndices;
        const activeIndices = candidates.filter(idx =>
            currentTimeMs >= subtitlesData[idx].startMs && currentTimeMs < subtitlesData[idx].endMs);
        const activeKey = activeIndices.join(',') || null;

        // 字幕改變了（或消失了）才更新畫面
        if (activeKey !== currentActiveSubtitle) {
            currentActiveSubtitle = activeKey;
            const activeSubs = activeIndices.map(idx => subtitlesData[idx]);
            updateCustomCaptions(
                activeSubs.map(sub => sub.original).join('\n'),
                activeSubs.map(sub => sub.chinese).filter(Boolean).join('\n')
            );
        }

    }, 50); // 每 50 毫秒檢查一次，確保零延遲
}

// 初始化
function init() {
    debugLog("[YT Bilingual Subtitles] Init function started.");

    chrome.storage.local.get(['isEnabled', 'displayMode'], (result) => {
        isEnabled = result.isEnabled !== false;
        displayMode = result.displayMode || 'bilingual';
        applyActiveState(true);

        // 本腳本比 inject.js 晚載入，主動詢問一次目前的字幕狀態。
        // 字幕容器會在第一次需要顯示時才建立。
        window.postMessage({ type: 'YT_CAPTION_STATE_REQUEST' }, location.origin);
    });
}

init();
