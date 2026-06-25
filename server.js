const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const PORT = Number(process.env.PORT || 8000);
const ROOT = __dirname;
const HTML_FILE = path.join(ROOT, 'reference-ai-v3_4.html');
const DATA_DIR = path.join(ROOT, 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const ACTOR_ID = 'apify~instagram-reel-scraper';
const DAY_MS = 24 * 60 * 60 * 1000;
const HIGH_PERFORMER_MULTIPLE = 1.5;
const RECOMMENDATION_LIMIT = 10;

function emptyStore() {
  return {
    version: 1,
    settings: { token: '', refs: [], lastSyncAt: null },
    posts: {},
    archive: {},
    mediaCache: {},
    transcriptCache: {},
    recommendationCache: { generatedAt: null, posts: [], pendingAccounts: [] },
  };
}

function loadStore() {
  try {
    const saved = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    return {
      ...emptyStore(),
      ...saved,
      settings: { ...emptyStore().settings, ...(saved.settings || {}) },
      posts: saved.posts || {},
      archive: saved.archive || {},
      mediaCache: saved.mediaCache || {},
      transcriptCache: saved.transcriptCache || {},
      recommendationCache: {
        ...emptyStore().recommendationCache,
        ...(saved.recommendationCache || {}),
      },
    };
  } catch {
    return emptyStore();
  }
}

function saveStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporary = STORE_FILE + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(temporary, STORE_FILE);
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

function safeFilename(value, fallback = 'video.mp4') {
  const cleaned = String(value || '')
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

function canonicalMediaUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    url.search = '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '') + '/';
    return url.href;
  } catch {
    return String(value || '').trim();
  }
}

function isBlockedDownloadHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0.0.0.0') return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
  const private172 = host.match(/^172\.(\d{1,3})\./);
  return private172 ? Number(private172[1]) >= 16 && Number(private172[1]) <= 31 : false;
}

async function proxyDownload(response, urlValue, filenameValue) {
  let sourceUrl;
  try {
    sourceUrl = new URL(urlValue);
  } catch {
    return sendJson(response, 400, { error: '다운로드 URL이 올바르지 않습니다.' });
  }
  if (sourceUrl.protocol !== 'https:' || isBlockedDownloadHost(sourceUrl.hostname)) {
    return sendJson(response, 400, { error: '허용되지 않은 다운로드 URL입니다.' });
  }

  const upstream = await fetch(sourceUrl, {
    redirect: 'follow',
    headers: {
      'User-Agent': 'Mozilla/5.0',
      Accept: 'video/*,audio/*,application/octet-stream;q=0.9,*/*;q=0.8',
    },
  });
  if (!upstream.ok || !upstream.body) {
    return sendJson(response, 502, {
      error: `원본 파일을 가져오지 못했습니다. (${upstream.status})`,
    });
  }

  const filename = safeFilename(filenameValue);
  const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
  const contentLength = upstream.headers.get('content-length');
  const headers = {
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Cache-Control': 'no-store',
  };
  if (contentLength) headers['Content-Length'] = contentLength;
  response.writeHead(200, headers);

  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!response.write(Buffer.from(value))) {
        await new Promise(resolve => response.once('drain', resolve));
      }
    }
    response.end();
  } catch (error) {
    response.destroy(error);
  }
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.on('data', chunk => {
      body += chunk;
      if (body.length > 1_000_000) request.destroy();
    });
    request.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('요청 JSON 형식이 올바르지 않습니다.'));
      }
    });
    request.on('error', reject);
  });
}

function cleanUsername(value) {
  const username = String(value || '').trim().replace(/^@/, '');
  return /^[a-zA-Z0-9._]{1,30}$/.test(username) ? username : '';
}

function accountName(item) {
  const inputAccount = typeof item.inputUrl === 'string'
    ? item.inputUrl.split('/').filter(Boolean).pop()
    : '';
  return cleanUsername(
    item.ownerUsername ?? item.username ?? item.owner?.username ?? inputAccount
  );
}

function viewCount(item) {
  const value = Number(
    item.videoViewCount ?? item.videoPlayCount ?? item.playCount ?? item.viewsCount
  );
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function metricCount(item, names) {
  for (const name of names) {
    const value = item[name];
    if (value === null || value === undefined || value === '') continue;
    const number = Number(value);
    if (Number.isFinite(number) && number >= 0) return number;
  }
  return 0;
}

function weightedReactionRate(item) {
  const views = viewCount(item);
  if (views <= 0) return 0;
  const likes = metricCount(item, ['likesCount', 'likeCount']);
  const comments = metricCount(item, ['commentsCount', 'commentCount']);
  const saves = metricCount(item, ['savesCount', 'saveCount']);
  const shares = metricCount(item, ['sharesCount', 'shareCount', 'reshareCount']);
  return (
    likes / views
    + (comments / views) * 3
    + (saves / views) * 4
    + (shares / views) * 5
  );
}

function postTimestamp(item) {
  const timestamp = new Date(item.timestamp || item.publishedAt || 0).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function postKey(item) {
  return String(item.id || item.shortCode || item.url || item.postUrl || '');
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function calculateChannelBaselines(items, allowedAccounts) {
  const grouped = new Map();
  if (allowedAccounts) {
    for (const account of allowedAccounts) grouped.set(account, []);
  }
  for (const item of items) {
    const account = accountName(item);
    if (!account || (allowedAccounts && !allowedAccounts.has(account))) continue;
    if (!grouped.has(account)) grouped.set(account, []);
    grouped.get(account).push(item);
  }

  const baselines = new Map();
  const pendingAccounts = [];
  for (const [account, accountItems] of grouped) {
    const latest = accountItems
      .filter(item => viewCount(item) > 0)
      .sort((a, b) => postTimestamp(b) - postTimestamp(a))
      .slice(0, 10);
    if (latest.length < 3) {
      pendingAccounts.push(account);
      continue;
    }
    const baselineViews = median(latest.map(viewCount));
    const baselineReactionRate =
      latest.reduce((sum, item) => sum + weightedReactionRate(item), 0) / latest.length;
    baselines.set(account, {
      sampleSize: latest.length,
      baselineViews,
      baselineReactionRate,
    });
  }
  return { baselines, pendingAccounts };
}

function scorePost(item, baseline) {
  const views = viewCount(item);
  if (!baseline || baseline.sampleSize < 3 || baseline.baselineViews <= 0) return null;
  if (views < 1000 || views < baseline.baselineViews * 0.2) return null;

  const reactionRate = weightedReactionRate(item);
  const viewMultiple = views / baseline.baselineViews;
  const reactionMultiple = baseline.baselineReactionRate > 0
    ? reactionRate / baseline.baselineReactionRate
    : 0;
  const performanceMultiple = viewMultiple * 0.6 + reactionMultiple * 0.4;
  if (!Number.isFinite(performanceMultiple)) return null;

  return {
    baselineViews: baseline.baselineViews,
    baselineReactionRate: baseline.baselineReactionRate,
    reactionRate,
    viewMultiple,
    reactionMultiple,
    performanceMultiple,
    sampleSize: baseline.sampleSize,
  };
}

function selectRecommendations(store) {
  const currentPosts = Object.values(store.posts);
  const candidates = new Map();
  const allowedAccounts = new Set(store.settings.refs.map(cleanUsername).filter(Boolean));
  const { baselines, pendingAccounts } = calculateChannelBaselines(currentPosts, allowedAccounts);

  for (const item of currentPosts) {
    const key = postKey(item);
    const account = accountName(item);
    const score = scorePost(item, baselines.get(account));
    if (!key || !account || !allowedAccounts.has(account) || !score) continue;
    candidates.set(key, {
      ...item,
      _baselineViews: score.baselineViews,
      _baselineReactionRate: score.baselineReactionRate,
      _reactionRate: score.reactionRate,
      _viewMultiple: score.viewMultiple,
      _reactionMultiple: score.reactionMultiple,
      _performanceMultiple: score.performanceMultiple,
      _sampleSize: score.sampleSize,
    });
  }

  for (const item of Object.values(store.archive)) {
    const key = postKey(item);
    const account = accountName(item);
    if (
      !key
      || !account
      || !allowedAccounts.has(account)
      || !Number.isFinite(Number(item._performanceMultiple))
    ) continue;
    if (!candidates.has(key)) candidates.set(key, item);
  }

  const ranked = [...candidates.values()].sort((a, b) =>
    Number(b._performanceMultiple) - Number(a._performanceMultiple)
    || viewCount(b) - viewCount(a)
  );
  const accountCount = new Set(ranked.map(accountName)).size;
  const perAccountLimit = Math.max(1, Math.ceil(RECOMMENDATION_LIMIT / Math.max(1, accountCount)));
  const selected = [];
  const selectedKeys = new Set();
  const counts = new Map();

  for (const item of ranked) {
    const account = accountName(item);
    const count = counts.get(account) || 0;
    if (count >= perAccountLimit) continue;
    selected.push(item);
    selectedKeys.add(postKey(item));
    counts.set(account, count + 1);
    if (selected.length === RECOMMENDATION_LIMIT) break;
  }

  for (const item of ranked) {
    if (selected.length === RECOMMENDATION_LIMIT) break;
    if (selectedKeys.has(postKey(item))) continue;
    selected.push(item);
  }
  return { posts: selected, pendingAccounts };
}

async function apifyJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { error: { message: text } };
  }
  if (!response.ok) {
    throw new Error(payload.error?.message || `Apify 요청 실패 (${response.status})`);
  }
  return payload;
}

async function pollRun(runId, token, maxWait = 180000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < maxWait) {
    await new Promise(resolve => setTimeout(resolve, 2500));
    const payload = await apifyJson(
      `https://api.apify.com/v2/actor-runs/${encodeURIComponent(runId)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const status = payload.data?.status;
    if (status === 'SUCCEEDED') return payload.data;
    if (['FAILED', 'ABORTED', 'TIMED-OUT'].includes(status)) {
      throw new Error(`Instagram Reel Scraper가 ${status} 상태로 종료됐습니다.`);
    }
  }
  throw new Error('Instagram Reel Scraper 실행 시간이 3분을 초과했습니다.');
}

function mergeCollectedPosts(store, collected) {
  const now = new Date().toISOString();
  for (const item of collected) {
    const key = postKey(item);
    if (!key || !accountName(item)) continue;
    store.posts[key] = {
      ...(store.posts[key] || {}),
      ...item,
      _collectedAt: now,
    };
  }

  const allowedAccounts = new Set(store.settings.refs.map(cleanUsername).filter(Boolean));
  const { baselines } = calculateChannelBaselines(Object.values(store.posts), allowedAccounts);
  for (const item of Object.values(store.posts)) {
    const key = postKey(item);
    const score = scorePost(item, baselines.get(accountName(item)));
    if (score && score.performanceMultiple >= HIGH_PERFORMER_MULTIPLE) {
      store.archive[key] = {
        ...item,
        _baselineViews: score.baselineViews,
        _baselineReactionRate: score.baselineReactionRate,
        _reactionRate: score.reactionRate,
        _viewMultiple: score.viewMultiple,
        _reactionMultiple: score.reactionMultiple,
        _performanceMultiple: score.performanceMultiple,
        _sampleSize: score.sampleSize,
        _archivedAt: store.archive[key]?._archivedAt || now,
      };
    }
  }

  const retentionCutoff = Date.now() - 14 * DAY_MS;
  const keepKeys = new Set();
  const grouped = new Map();
  for (const item of Object.values(store.posts)) {
    const account = accountName(item);
    if (!grouped.has(account)) grouped.set(account, []);
    grouped.get(account).push(item);
  }
  for (const accountItems of grouped.values()) {
    accountItems
      .sort((a, b) => postTimestamp(b) - postTimestamp(a))
      .slice(0, 10)
      .forEach(item => keepKeys.add(postKey(item)));
  }
  for (const [key, item] of Object.entries(store.posts)) {
    if (!keepKeys.has(key) && postTimestamp(item) && postTimestamp(item) < retentionCutoff) {
      delete store.posts[key];
    }
  }
}

async function collect(store, forceInitial = false) {
  const token = store.settings.token;
  const refs = store.settings.refs.map(cleanUsername).filter(Boolean);
  if (!token) throw new Error('서버에 Apify 토큰이 저장되지 않았습니다.');
  if (!refs.length) throw new Error('레퍼런스 채널이 저장되지 않았습니다.');

  const initial = forceInitial || !store.settings.lastSyncAt;
  const lookback = initial ? '10 days' : '2 days';
  const resultsLimit = initial ? 30 : 10;
  const runPayload = await apifyJson(
    `https://api.apify.com/v2/acts/${ACTOR_ID}/runs`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        username: refs,
        resultsLimit,
        onlyPostsNewerThan: lookback,
        skipPinnedPosts: true,
        includeSharesCount: true,
        includeTranscript: false,
        includeDownloadedVideo: false,
      }),
    }
  );

  const runId = runPayload.data?.id;
  if (!runId) throw new Error('Apify 실행 ID를 받지 못했습니다.');
  const run = await pollRun(runId, token);
  if (!run.defaultDatasetId) throw new Error('Apify Dataset ID를 받지 못했습니다.');
  const collected = await apifyJson(
    `https://api.apify.com/v2/datasets/${encodeURIComponent(run.defaultDatasetId)}/items?clean=true&format=json`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!Array.isArray(collected)) throw new Error('Apify Dataset 형식이 올바르지 않습니다.');

  mergeCollectedPosts(store, collected);
  store.settings.lastSyncAt = new Date().toISOString();
  const recommendationResult = selectRecommendations(store);
  store.recommendationCache = {
    generatedAt: new Date().toISOString(),
    posts: recommendationResult.posts,
    pendingAccounts: recommendationResult.pendingAccounts,
  };
  saveStore(store);
  return {
    mode: initial ? 'initial-10-days' : 'incremental-2-days',
    collected: collected.length,
    recommendations: recommendationResult.posts,
    pendingAccounts: recommendationResult.pendingAccounts,
    lastSyncAt: store.settings.lastSyncAt,
  };
}

let collectionPromise = null;
async function collectOnce(store, forceInitial = false) {
  if (!collectionPromise) {
    collectionPromise = collect(store, forceInitial).finally(() => {
      collectionPromise = null;
    });
  }
  return collectionPromise;
}

async function handleApi(request, response, pathname, store) {
  if (request.method === 'POST' && pathname === '/api/settings') {
    const body = await readJson(request);
    const refs = Array.isArray(body.refs)
      ? [...new Set(body.refs.map(cleanUsername).filter(Boolean))].slice(0, 10)
      : store.settings.refs;
    const token = typeof body.token === 'string' && body.token.trim()
      ? body.token.trim()
      : store.settings.token;
    if (token && !token.startsWith('apify_api_')) {
      return sendJson(response, 400, { error: 'Apify 토큰 형식이 올바르지 않습니다.' });
    }
    const refsChanged = JSON.stringify(refs) !== JSON.stringify(store.settings.refs);
    store.settings = {
      ...store.settings,
      token,
      refs,
      lastSyncAt: refsChanged ? null : store.settings.lastSyncAt,
    };
    if (refsChanged) {
      store.posts = {};
      store.recommendationCache = { generatedAt: null, posts: [], pendingAccounts: [] };
    }
    saveStore(store);
    return sendJson(response, 200, {
      ok: true,
      refs,
      hasToken: Boolean(token),
      lastSyncAt: store.settings.lastSyncAt,
    });
  }

  if (request.method === 'GET' && pathname === '/api/status') {
    return sendJson(response, 200, {
      hasToken: Boolean(store.settings.token),
      refs: store.settings.refs,
      lastSyncAt: store.settings.lastSyncAt,
      cachedAt: store.recommendationCache.generatedAt,
      postCount: Object.keys(store.posts).length,
      archiveCount: Object.keys(store.archive).length,
      mediaCacheCount: Object.keys(store.mediaCache).length,
      transcriptCacheCount: Object.keys(store.transcriptCache).length,
    });
  }

  if (request.method === 'GET' && pathname === '/api/download') {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    return proxyDownload(response, url.searchParams.get('url'), url.searchParams.get('filename'));
  }

  if (request.method === 'POST' && pathname === '/api/media-info') {
    try {
      const body = await readJson(request);
      const sourceUrl = String(body.url || '').trim();
      let parsedUrl;
      try {
        parsedUrl = new URL(sourceUrl);
      } catch {
        return sendJson(response, 400, { error: 'Instagram 링크 형식이 올바르지 않습니다.' });
      }
      if (!/(^|\.)instagram\.com$/i.test(parsedUrl.hostname)) {
        return sendJson(response, 400, { error: '현재 서버 다운로드는 Instagram 링크만 지원합니다.' });
      }
      const cacheKey = canonicalMediaUrl(sourceUrl);
      const mediaCached = store.mediaCache[cacheKey];
      if (mediaCached?.item?.videoUrl) {
        return sendJson(response, 200, {
          source: 'media-cache',
          cachedAt: mediaCached.cachedAt,
          item: mediaCached.item,
        });
      }

      const allSaved = [
        ...Object.values(store.posts),
        ...Object.values(store.archive),
        ...(store.recommendationCache.posts || []),
      ];
      const saved = allSaved.find(item =>
        canonicalMediaUrl(item.url || item.postUrl) === cacheKey
      );
      if (saved?.videoUrl) {
        store.mediaCache[cacheKey] = {
          cachedAt: new Date().toISOString(),
          item: saved,
        };
        saveStore(store);
        return sendJson(response, 200, { source: 'recommendation-cache', item: saved });
      }

      if (!store.settings.token) {
        return sendJson(response, 400, { error: '서버에 Apify 토큰이 저장되지 않았습니다.' });
      }
      const runPayload = await apifyJson(
        `https://api.apify.com/v2/acts/${ACTOR_ID}/runs`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${store.settings.token}`,
          },
          body: JSON.stringify({
            username: [sourceUrl],
            resultsLimit: 1,
            includeSharesCount: false,
            includeTranscript: false,
            includeDownloadedVideo: false,
          }),
        }
      );
      const runId = runPayload.data?.id;
      if (!runId) throw new Error('Apify 실행 ID를 받지 못했습니다.');
      const run = await pollRun(runId, store.settings.token);
      const items = await apifyJson(
        `https://api.apify.com/v2/datasets/${encodeURIComponent(run.defaultDatasetId)}/items?clean=true&format=json`,
        { headers: { Authorization: `Bearer ${store.settings.token}` } }
      );
      const item = Array.isArray(items) ? items.find(value => value.videoUrl) : null;
      if (!item) throw new Error('이 Instagram 콘텐츠에서 영상 파일 URL을 찾지 못했습니다.');
      store.mediaCache[cacheKey] = {
        cachedAt: new Date().toISOString(),
        item,
      };
      saveStore(store);
      return sendJson(response, 200, { source: 'apify', item });
    } catch (error) {
      return sendJson(response, 502, { error: error.message });
    }
  }

  if (request.method === 'POST' && pathname === '/api/transcripts') {
    try {
      const body = await readJson(request);
      const urls = Array.isArray(body.urls)
        ? [...new Set(body.urls.map(value => String(value || '').trim()).filter(Boolean))].slice(0, 5)
        : [];
      if (!urls.length) return sendJson(response, 400, { error: '자막을 추출할 링크가 없습니다.' });

      const cachedItems = new Map();
      const missingUrls = [];
      for (const url of urls) {
        const key = canonicalMediaUrl(url);
        const cached = store.transcriptCache[key];
        if (cached?.item) cachedItems.set(key, cached.item);
        else missingUrls.push(url);
      }

      let newItems = [];
      if (missingUrls.length) {
        if (!store.settings.token) {
          return sendJson(response, 400, { error: '서버에 Apify 토큰이 저장되지 않았습니다.' });
        }
        const runPayload = await apifyJson(
          'https://api.apify.com/v2/acts/invideoiq~video-transcriber/runs',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${store.settings.token}`,
            },
            body: JSON.stringify({ video_urls: missingUrls }),
          }
        );
        const runId = runPayload.data?.id;
        if (!runId) throw new Error('자막 추출 실행 ID를 받지 못했습니다.');
        const run = await pollRun(runId, store.settings.token);
        if (!run.defaultDatasetId) throw new Error('자막 추출 Dataset ID를 받지 못했습니다.');
        newItems = await apifyJson(
          `https://api.apify.com/v2/datasets/${encodeURIComponent(run.defaultDatasetId)}/items?clean=true&format=json`,
          { headers: { Authorization: `Bearer ${store.settings.token}` } }
        );
        if (!Array.isArray(newItems)) throw new Error('자막 Dataset 형식이 올바르지 않습니다.');

        missingUrls.forEach((url, index) => {
          const key = canonicalMediaUrl(url);
          const item = newItems.find(value =>
            canonicalMediaUrl(
              value._sourceUrl
              || value.videoUrl
              || value.url
              || value.inputUrl
              || value.originalUrl
            ) === key
          ) || newItems[index];
          if (!item) return;
          const storedItem = { ...item, _sourceUrl: url, _cachedAt: new Date().toISOString() };
          store.transcriptCache[key] = {
            cachedAt: storedItem._cachedAt,
            item: storedItem,
          };
          cachedItems.set(key, storedItem);
        });
        saveStore(store);
      }

      const items = urls
        .map(url => cachedItems.get(canonicalMediaUrl(url)))
        .filter(Boolean);
      return sendJson(response, 200, {
        source: missingUrls.length ? 'mixed' : 'cache',
        cachedCount: urls.length - missingUrls.length,
        extractedCount: missingUrls.length,
        items,
      });
    } catch (error) {
      return sendJson(response, 502, { error: error.message });
    }
  }

  if (request.method === 'GET' && pathname === '/api/extraction-history') {
    const downloads = Object.entries(store.mediaCache).map(([url, entry]) => ({
      url,
      cachedAt: entry.cachedAt,
      title: entry.item?.title || entry.item?.caption || 'Instagram 영상',
      hasVideoUrl: Boolean(entry.item?.videoUrl),
      item: entry.item,
    }));
    const transcripts = Object.entries(store.transcriptCache).map(([url, entry]) => ({
      url,
      cachedAt: entry.cachedAt,
      title: entry.item?.title || entry.item?.videoTitle || '자막 추출 결과',
      segmentCount: (entry.item?.transcript || entry.item?.segments || []).length,
    }));
    return sendJson(response, 200, { downloads, transcripts });
  }

  if (request.method === 'GET' && pathname === '/api/recommendations') {
    const cached = store.recommendationCache.posts || [];
    if (store.recommendationCache.generatedAt) {
      const lastSync = new Date(store.settings.lastSyncAt || 0).getTime();
      const stale = !lastSync || Date.now() - lastSync >= 20 * 60 * 60 * 1000;
      if (stale) {
        collectOnce(store).catch(error => console.error('백그라운드 증분 수집 실패:', error.message));
      }
      return sendJson(response, 200, {
        source: stale ? 'cache-refreshing' : 'cache',
        generatedAt: store.recommendationCache.generatedAt,
        posts: cached,
        pendingAccounts: store.recommendationCache.pendingAccounts || [],
      });
    }
    try {
      const result = await collectOnce(store);
      return sendJson(response, 200, {
        source: result.mode,
        generatedAt: store.recommendationCache.generatedAt,
        posts: result.recommendations,
        pendingAccounts: result.pendingAccounts || [],
      });
    } catch (error) {
      return sendJson(response, 502, { error: error.message });
    }
  }

  if (request.method === 'POST' && pathname === '/api/sync') {
    try {
      const result = await collectOnce(store);
      return sendJson(response, 200, result);
    } catch (error) {
      return sendJson(response, 502, { error: error.message });
    }
  }

  return sendJson(response, 404, { error: 'API를 찾을 수 없습니다.' });
}

function startServer() {
  const store = loadStore();
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
      if (url.pathname.startsWith('/api/')) {
        return await handleApi(request, response, url.pathname, store);
      }
      if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/reference-ai-v3_4.html')) {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return fs.createReadStream(HTML_FILE).pipe(response);
      }
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Not found');
    } catch (error) {
      sendJson(response, 500, { error: error.message });
    }
  });

  server.listen(PORT, () => {
    console.log(`Reference AI server: http://localhost:${PORT}`);
  });

  // 서버가 계속 실행 중이면 매일 캐시를 갱신합니다.
  setInterval(() => {
    if (!store.settings.token || !store.settings.refs.length) return;
    const lastSync = new Date(store.settings.lastSyncAt || 0).getTime();
    if (Date.now() - lastSync < 20 * 60 * 60 * 1000) return;
    collectOnce(store).catch(error => console.error('자동 증분 수집 실패:', error.message));
  }, 60 * 60 * 1000).unref();
  return server;
}

if (require.main === module) startServer();

module.exports = {
  calculateChannelBaselines,
  median,
  scorePost,
  selectRecommendations,
  weightedReactionRate,
};
