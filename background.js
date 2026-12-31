// background.js - Service worker: stream sniffing, multi-job HLS orchestration

const tabMediaMap = new Map();    // tabId -> Map(url -> mediaItem)
const activeJobs  = new Map();    // downloadId -> job

const VIDEO_EXT_REGEX = /\.(mp4|webm|mkv|mov|m4v|ogv)(\?.*)?$/i;
const HLS_REGEX       = /(\.m3u8|hls\/|master\.m3u8|playlist\.m3u8)(\?.*)?$/i;
const MAX_CONCURRENT  = 10;
const HAS_OFFSCREEN   = typeof chrome !== "undefined" && Boolean(chrome.offscreen);
const IS_FIREFOX      = typeof browser !== "undefined" || (typeof navigator !== "undefined" && /Firefox/i.test(navigator.userAgent));
const NATIVE_HOST_NAME = "com.mainvideodownloader.native";

const localHlsAbortControllers = new Map(); // downloadId -> AbortController (Firefox / non-offscreen)
const nativePorts              = new Map(); // downloadId -> runtime.Port (yt-dlp native messaging)

function sanitizeDownloadFilename(filename) {
  let safe = (filename || "video").replace(/[\\/:*?"<>|]/g, "_").trim().replace(/\.m3u8$/i, "");
  if (!/\.[a-zA-Z0-9]{2,5}$/.test(safe)) {
    safe += ".mp4";
  }
  return safe;
}

async function exportYouTubeCookiesTxt(cookieStoreId) {
  if (!chrome.cookies || !chrome.cookies.getAll) return "";
  try {
    const queryBase = cookieStoreId ? { storeId: cookieStoreId } : {};
    const [ytCookies, googleCookies] = await Promise.all([
      chrome.cookies.getAll({ ...queryBase, domain: "youtube.com" }).catch(() => []),
      chrome.cookies.getAll({ ...queryBase, domain: "google.com" }).catch(() => [])
    ]);
    const seen = new Set();
    const lines = ["# Netscape HTTP Cookie File"];
    for (const c of [...ytCookies, ...googleCookies]) {
      const key = `${c.domain}|${c.path}|${c.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const includeSubdomains = c.domain.startsWith(".") ? "TRUE" : "FALSE";
      const secure = c.secure ? "TRUE" : "FALSE";
      const expiry = c.expirationDate ? Math.floor(c.expirationDate) : 0;
      lines.push(`${c.domain}\t${includeSubdomains}\t${c.path}\t${secure}\t${expiry}\t${c.name}\t${c.value}`);
    }
    return lines.length > 1 ? lines.join("\n") + "\n" : "";
  } catch {
    return "";
  }
}

let jobCounter = 0;
function newDownloadId() { return `dl-${Date.now()}-${++jobCounter}`; }

// ── Keep-alive ──────────────────────────────────────────────────────────────
let keepAliveInterval = null;

function ensureKeepAlive() {
  if (!keepAliveInterval) {
    keepAliveInterval = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 15000);
  }
}

function clearKeepAliveIfIdle() {
  const hasActive = [...activeJobs.values()].some(j => j.status === "downloading");
  if (!hasActive && keepAliveInterval) {
    clearInterval(keepAliveInterval);
    keepAliveInterval = null;
  }
}

// ── Offscreen document (single, shared for all concurrent jobs) ──────────────
// Create/close are serialized through offscreenOpChain so a job starting up can
// never race a different job's teardown of the shared document (see: a job
// could see offscreenReady=true, skip creating a doc, and send its work to a
// document that's mid-close — silently losing that job).
let offscreenReady = false;
let offscreenOpChain = Promise.resolve();

function withOffscreenLock(fn) {
  const result = offscreenOpChain.then(fn, fn);
  offscreenOpChain = result.catch(() => {});
  return result;
}

function ensureOffscreenDocument() {
  if (!HAS_OFFSCREEN) return Promise.resolve();
  return withOffscreenLock(async () => {
    if (offscreenReady) {
      const exists = await chrome.offscreen.hasDocument().catch(() => false);
      if (exists) return;
      offscreenReady = false;
    }

    try {
      await chrome.offscreen.createDocument({
        url: "offscreen/offscreen.html",
        reasons: ["BLOBS"],
        justification: "Assemble video stream segments and create downloadable Blob ObjectURL"
      });
      offscreenReady = true;
    } catch (err) {
      if (err.message && err.message.includes("Only a single offscreen document")) {
        offscreenReady = true; // already exists
      } else {
        throw err;
      }
    }
  });
}

function closeOffscreenIfIdle() {
  if (!HAS_OFFSCREEN) return Promise.resolve();
  return withOffscreenLock(async () => {
    const hasActive = [...activeJobs.values()].some(j => j.status === "downloading");
    if (!hasActive && offscreenReady) {
      try {
        const exists = await chrome.offscreen.hasDocument().catch(() => false);
        if (exists) await chrome.offscreen.closeDocument();
      } catch {}
      offscreenReady = false;
    }
  });
}

// ── Offscreen keep-alive connection ──────────────────────────────────────────
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "offscreen-keepalive") {
    port.onMessage.addListener(() => {
      ensureKeepAlive();
    });
    port.onDisconnect.addListener(() => {});
  }
});

// ── Badge helpers ────────────────────────────────────────────────────────────
function refreshBadge(tabId) {
  const allDownloading = [...activeJobs.values()].filter(j => j.status === "downloading");

  // 1. Set global fallback badge (shows download status across any tab without detected media)
  if (allDownloading.length === 0) {
    chrome.action.setBadgeText({ text: "" }).catch(() => {});
  } else if (allDownloading.length === 1) {
    const pct = allDownloading[0].progress?.percent || 0;
    chrome.action.setBadgeText({ text: `${pct}%` }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: "#2563EB" }).catch(() => {});
  } else {
    chrome.action.setBadgeText({ text: `${allDownloading.length}↓` }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: "#2563EB" }).catch(() => {});
  }

  // 2. Set per-tab badge override for tabs with detected streams
  // When the user views a tab with detected videos, show the count in green (#10B981)
  // so the user immediately sees the new stream is recognized, even during downloads!
  for (const [tid, mediaMap] of tabMediaMap.entries()) {
    const count = [...mediaMap.values()].filter(m => !m.isSegment).length;
    if (count > 0) {
      chrome.action.setBadgeText({ tabId: tid, text: String(count) }).catch(() => {});
      chrome.action.setBadgeBackgroundColor({ tabId: tid, color: "#10B981" }).catch(() => {});
    } else {
      // Clear per-tab override so it inherits the global download progress badge
      chrome.action.setBadgeText({ tabId: tid, text: "" }).catch(() => {});
    }
  }
}

// ── Track direct downloads via chrome.downloads ──────────────────────────────
chrome.downloads.onChanged.addListener((delta) => {
  for (const [id, job] of activeJobs) {
    if (job.type === "direct" && job.chromeDownloadId && job.chromeDownloadId === delta.id) {
      if (delta.state) {
        if (delta.state.current === "complete") {
          job.status = "completed";
          job.progress.percent = 100;
          refreshBadge(job.tabId);
          chrome.runtime.sendMessage({
            type: "DOWNLOAD_COMPLETED",
            downloadId: id,
            tabId: job.tabId,
            url: job.url,
            filename: job.filename,
            sizeBytes: job.progress.bytes
          }).catch(() => {});
          setTimeout(() => activeJobs.delete(id), 8000);
          clearKeepAliveIfIdle();
        } else if (delta.state.current === "interrupted") {
          job.status = "error";
          job.error = delta.error?.current || "Download interrupted";
          refreshBadge(job.tabId);
          chrome.runtime.sendMessage({
            type: "DOWNLOAD_ERROR",
            downloadId: id,
            tabId: job.tabId,
            url: job.url,
            error: job.error
          }).catch(() => {});
          setTimeout(() => activeJobs.delete(id), 8000);
          clearKeepAliveIfIdle();
        }
      }
      if (delta.bytesReceived && delta.bytesReceived.current !== undefined) {
        job.progress.bytes = delta.bytesReceived.current;
        if (delta.totalBytes && delta.totalBytes.current > 0) {
          job.progress.total = delta.totalBytes.current;
          job.progress.percent = Math.round((job.progress.bytes / delta.totalBytes.current) * 100);
        }
        chrome.runtime.sendMessage({
          type: "DIRECT_PROGRESS_UPDATE",
          downloadId: id,
          tabId: job.tabId,
          url: job.url,
          progress: job.progress
        }).catch(() => {});
        refreshBadge(job.tabId);
      }
    }
  }
});

// ── webRequest sniffing ──────────────────────────────────────────────────────
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId <= 0 || (details.statusCode && details.statusCode >= 400)) return;

    const ctHeader  = details.responseHeaders?.find(h => h.name.toLowerCase() === "content-type");
    const clHeader  = details.responseHeaders?.find(h => h.name.toLowerCase() === "content-length");
    const contentType = ctHeader?.value?.toLowerCase() || "";

    const isHls      = contentType.includes("mpegurl") || HLS_REGEX.test(details.url);
    const isVideoType= contentType.startsWith("video/");
    const isVideoExt = VIDEO_EXT_REGEX.test(details.url);

    if (!isVideoType && !isVideoExt && !isHls) return;

    const sizeBytes = clHeader ? parseInt(clHeader.value, 10) : null;
    if (sizeBytes === 0) return;
    if (!isHls && sizeBytes !== null && sizeBytes < 51200) return;

    const isSegment = /\.(ts|m4s)(\?.*)?$/i.test(details.url);

    if (!tabMediaMap.has(details.tabId)) tabMediaMap.set(details.tabId, new Map());
    const mediaItem = {
      url: details.url,
      type: isHls ? "application/x-mpegURL" : (contentType || "video/mp4"),
      isHls, isSegment,
      sizeBytes,
      referer: details.initiator || details.originUrl || details.documentUrl || null,
      detectedAt: Date.now()
    };
    tabMediaMap.get(details.tabId).set(details.url, mediaItem);

    // Broadcast stream detection to popup in real-time
    if (!isSegment) {
      chrome.runtime.sendMessage({
        type: "MEDIA_DETECTED",
        tabId: details.tabId,
        media: mediaItem
      }).catch(() => {});
    }

    refreshBadge(details.tabId);
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

// ── Tab lifecycle ─────────────────────────────────────────────────────────────
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    // Clear DOM media detection cache only on actual top-level URL navigation
    tabMediaMap.delete(tabId);
    refreshBadge(tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabMediaMap.delete(tabId);
  // Note: Closing the tab does NOT cancel active background downloads!
  refreshBadge(null);
});

// ── Message router ────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const senderTabId = sender.tab?.id || null;

  // ── Video detected by content script ──
  if (message.type === "VIDEO_DETECTED") {
    const tid = senderTabId || message.tabId;
    if (tid) {
      if (!tabMediaMap.has(tid)) tabMediaMap.set(tid, new Map());
      if (message.data?.mainVideo?.directUrl) {
        tabMediaMap.get(tid).set(message.data.mainVideo.directUrl, {
          url: message.data.mainVideo.directUrl,
          type: "video/mp4",
          isHls: false,
          isSegment: false,
          detectedAt: Date.now()
        });
      }
      refreshBadge(tid);
      // Forward to popup if open
      chrome.runtime.sendMessage({
        type: "VIDEO_DETECTED",
        tabId: tid,
        data: message.data
      }).catch(() => {});
    }
    sendResponse({ status: "ok" });
  }

  // ── Popup queries network-sniffed videos ──
  else if (message.type === "GET_NETWORK_VIDEOS") {
    const media = tabMediaMap.has(message.tabId)
      ? [...tabMediaMap.get(message.tabId).values()].sort((a, b) => {
          if (a.isHls && !b.isHls) return -1;
          if (!a.isHls && b.isHls) return 1;
          if (a.isSegment && !b.isSegment) return 1;
          if (!a.isSegment && b.isSegment) return -1;
          return (b.sizeBytes || 0) - (a.sizeBytes || 0);
        })
      : [];
    sendResponse({ videos: media });
  }

  // ── Popup queries all active download jobs ──
  else if (message.type === "GET_ALL_JOBS") {
    const jobs = [...activeJobs.values()]
      .map(j => ({
        downloadId: j.downloadId,
        tabId: j.tabId,
        url: j.url,
        type: j.type,
        filename: j.filename,
        status: j.status,
        progress: j.progress,
        error: j.error || null,
        isCurrentTab: message.tabId ? j.tabId === message.tabId : true
      }));
    sendResponse({ jobs });
  }

  // ── Popup starts a direct (non-HLS) download ──
  else if (message.type === "DOWNLOAD_VIDEO") {
    const { url, filename, referer, tabId } = message;

    if (!url || url.startsWith("blob:")) {
      sendResponse({ success: false, error: url ? "Blob URLs are not downloadable directly." : "No URL provided." });
      return true;
    }

    const safeFilename = sanitizeDownloadFilename(filename);

    const opts = {
      url,
      filename: safeFilename,
      saveAs: false
    };
    // Firefox forbids setting the Referer header in downloads.download()
    if (referer && !IS_FIREFOX) {
      opts.headers = [{ name: "Referer", value: referer }];
    }

    const downloadId = newDownloadId();
    const effectiveTabId = tabId || senderTabId;
    const job = {
      downloadId,
      tabId: effectiveTabId,
      url,
      filename: opts.filename,
      type: "direct",
      chromeDownloadId: null,
      status: "downloading",
      progress: { current: 0, total: 100, percent: 0, bytes: 0, stage: "downloading" },
      startedAt: Date.now()
    };
    if (effectiveTabId) {
      activeJobs.set(downloadId, job);
      ensureKeepAlive();
      refreshBadge(effectiveTabId);
    }

    const startDownload = (downloadOpts, allowRetryWithoutHeaders) => {
      chrome.downloads.download(downloadOpts, (dlId) => {
        if (chrome.runtime.lastError) {
          const errMsg = chrome.runtime.lastError.message || "Download failed";
          if (allowRetryWithoutHeaders && downloadOpts.headers) {
            const retryOpts = { ...downloadOpts };
            delete retryOpts.headers;
            startDownload(retryOpts, false);
            return;
          }
          if (effectiveTabId) {
            activeJobs.delete(downloadId);
            clearKeepAliveIfIdle();
            refreshBadge(effectiveTabId);
          }
          sendResponse({ success: false, error: errMsg });
        } else {
          job.chromeDownloadId = dlId;
          sendResponse({ success: true, downloadId, chromeDownloadId: dlId });
        }
      });
    };
    startDownload(opts, true);
    return true;
  }

  // ── Popup starts an HLS background download ──
  else if (message.type === "START_HLS_DOWNLOAD") {
    const activeCount = [...activeJobs.values()].filter(j => j.status === "downloading").length;
    if (activeCount >= MAX_CONCURRENT) {
      sendResponse({ success: false, error: `Max ${MAX_CONCURRENT} concurrent downloads reached.` });
      return true;
    }

    const downloadId = newDownloadId();
    const job = {
      downloadId,
      tabId: message.tabId,
      url: message.url,
      filename: message.filename,
      referer: message.referer,
      type: "hls",
      status: "downloading",
      progress: { current: 0, total: 0, percent: 0, bytes: 0, stage: "init" },
      error: null,
      startedAt: Date.now()
    };
    activeJobs.set(downloadId, job);
    ensureKeepAlive();
    refreshBadge(message.tabId);

    if (HAS_OFFSCREEN) {
      ensureOffscreenDocument().then(() => {
        chrome.runtime.sendMessage({
          type: "OFFSCREEN_START_HLS",
          downloadId,
          tabId: message.tabId,
          url: message.url,
          filename: message.filename,
          referer: message.referer
        }).catch(err => {
          console.error("[Background] offscreen message failed:", err);
          job.status = "error";
          job.error = err.message;
          clearKeepAliveIfIdle();
          closeOffscreenIfIdle();
        });
      }).catch(err => {
        console.error("[Background] offscreen creation failed:", err);
        job.status = "error";
        job.error = err.message;
        clearKeepAliveIfIdle();
      });
    } else {
      startLocalHlsJob(job);
    }

    sendResponse({ success: true, downloadId });
  }

  // ── Popup starts a YouTube / yt-dlp native-messaging download ──
  else if (message.type === "START_YTDLP_DOWNLOAD") {
    const activeCount = [...activeJobs.values()].filter(j => j.status === "downloading").length;
    if (activeCount >= MAX_CONCURRENT) {
      sendResponse({ success: false, error: `Max ${MAX_CONCURRENT} concurrent downloads reached.` });
      return true;
    }

    const downloadId = newDownloadId();
    const job = {
      downloadId,
      tabId: message.tabId,
      url: message.url,
      filename: message.filename,
      type: "ytdlp",
      status: "downloading",
      progress: { current: 0, total: 100, percent: 0, bytes: 0, stage: "ytdlp", detail: "Starting yt-dlp..." },
      error: null,
      startedAt: Date.now()
    };

    let port;
    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    } catch (err) {
      sendResponse({
        success: false,
        error: `Native host unavailable (${err.message}). Run ./native-host/install.sh`
      });
      return true;
    }

    activeJobs.set(downloadId, job);
    nativePorts.set(downloadId, port);
    ensureKeepAlive();
    refreshBadge(message.tabId);

    port.onMessage.addListener((resp) => {
      if (resp.type === "progress") {
        job.progress = {
          current: resp.percent || 0,
          total: 100,
          percent: resp.percent || 0,
          bytes: 0,
          stage: "ytdlp",
          detail: resp.detail || ""
        };
        refreshBadge(job.tabId);
        chrome.runtime.sendMessage({
          type: "HLS_PROGRESS_UPDATE",
          downloadId,
          tabId: job.tabId,
          url: job.url,
          progress: job.progress
        }).catch(() => {});
      } else if (resp.type === "completed") {
        job.status = "completed";
        job.progress.percent = 100;
        job.sizeBytes = resp.sizeBytes || 0;
        nativePorts.delete(downloadId);
        try { port.disconnect(); } catch {}
        chrome.runtime.sendMessage({
          type: "HLS_COMPLETED",
          downloadId,
          tabId: job.tabId,
          url: job.url,
          filename: resp.filename || job.filename,
          sizeBytes: resp.sizeBytes || 0
        }).catch(() => {});
        setTimeout(() => activeJobs.delete(downloadId), 8000);
        refreshBadge(job.tabId);
        clearKeepAliveIfIdle();
      } else if (resp.type === "cancelled") {
        job.status = "cancelled";
        nativePorts.delete(downloadId);
        activeJobs.delete(downloadId);
        try { port.disconnect(); } catch {}
        refreshBadge(job.tabId);
        clearKeepAliveIfIdle();
      } else if (resp.type === "error") {
        job.status = "error";
        job.error = resp.error || "yt-dlp failed";
        nativePorts.delete(downloadId);
        try { port.disconnect(); } catch {}
        chrome.runtime.sendMessage({
          type: "HLS_ERROR",
          downloadId,
          tabId: job.tabId,
          url: job.url,
          error: job.error
        }).catch(() => {});
        refreshBadge(job.tabId);
        clearKeepAliveIfIdle();
      }
    });

    port.onDisconnect.addListener((disconnectedPort) => {
      nativePorts.delete(downloadId);
      if (job.status === "downloading") {
        const lastErr =
          disconnectedPort?.error?.message ||
          port.error?.message ||
          chrome.runtime.lastError?.message ||
          "Native host disconnected";
        job.status = "error";
        job.error = lastErr.includes("not found") || lastErr.includes("No such native application")
          ? "Native host not installed. Run ./native-host/install.sh"
          : lastErr;
        chrome.runtime.sendMessage({
          type: "HLS_ERROR",
          downloadId,
          tabId: job.tabId,
          url: job.url,
          error: job.error
        }).catch(() => {});
        refreshBadge(job.tabId);
        clearKeepAliveIfIdle();
      }
    });

    exportYouTubeCookiesTxt(message.cookieStoreId).then((cookiesTxt) => {
      try {
        port.postMessage({
          action: "download",
          url: message.url,
          filename: message.filename,
          browser: IS_FIREFOX ? "firefox" : "chrome",
          cookiesTxt
        });
      } catch {}
    });

    sendResponse({ success: true, downloadId });
    return true;
  }

  // ── Cancel active download ──
  else if (message.type === "CANCEL_DOWNLOAD") {
    const { downloadId, tabId } = message;
    let targetJobs = [];

    if (downloadId && downloadId !== "all" && activeJobs.has(downloadId)) {
      targetJobs.push(activeJobs.get(downloadId));
    } else if (downloadId === "all") {
      targetJobs = [...activeJobs.values()].filter(j => j.status === "downloading");
    } else if (tabId) {
      targetJobs = [...activeJobs.values()].filter(j => j.tabId === tabId && j.status === "downloading");
    }

    const cancelledUrls = [];
    for (const job of targetJobs) {
      job.status = "cancelled";
      cancelledUrls.push(job.url);
      if (job.type === "direct" && job.chromeDownloadId) {
        chrome.downloads.cancel(job.chromeDownloadId, () => {
          chrome.downloads.erase({ id: job.chromeDownloadId }, () => {});
        });
      } else if (job.type === "ytdlp") {
        const port = nativePorts.get(job.downloadId);
        if (port) {
          try { port.postMessage({ action: "cancel" }); } catch {}
          nativePorts.delete(job.downloadId);
        }
      } else if (HAS_OFFSCREEN) {
        chrome.runtime.sendMessage({
          type: "OFFSCREEN_CANCEL_HLS",
          downloadId: job.downloadId,
          tabId: job.tabId
        }).catch(() => {});
      } else {
        const controller = localHlsAbortControllers.get(job.downloadId);
        if (controller) {
          controller.abort();
          localHlsAbortControllers.delete(job.downloadId);
        }
      }
      activeJobs.delete(job.downloadId);
    }

    const tid = tabId || targetJobs[0]?.tabId;
    if (tid) refreshBadge(tid);
    clearKeepAliveIfIdle();
    closeOffscreenIfIdle();

    chrome.runtime.sendMessage({
      type: "DOWNLOAD_CANCELLED",
      downloadId,
      all: !downloadId || downloadId === "all",
      urls: cancelledUrls,
      tabId: tid
    }).catch(() => {});

    sendResponse({ success: true });
    return true;
  }

  // ── Offscreen: progress update ──
  else if (message.type === "HLS_PROGRESS_UPDATE") {
    const job = activeJobs.get(message.downloadId);
    if (job) {
      job.progress = message.progress;
      refreshBadge(job.tabId);
    }
    // Forward to popup (if open) with url
    chrome.runtime.sendMessage({ ...message, url: job?.url }).catch(() => {});
  }

  // ── Offscreen: blob ready → trigger chrome.downloads ──
  else if (message.type === "OFFSCREEN_BLOB_READY") {
    triggerBlobDownload(message);
  }

  // ── Offscreen: download cancelled ──
  else if (message.type === "HLS_CANCELLED") {
    const job = activeJobs.get(message.downloadId);
    const url = job?.url;
    if (job) { job.status = "cancelled"; activeJobs.delete(message.downloadId); }
    if (message.tabId) refreshBadge(message.tabId);
    chrome.runtime.sendMessage({ type: "DOWNLOAD_CANCELLED", ...message, url }).catch(() => {});
    clearKeepAliveIfIdle();
    closeOffscreenIfIdle();
  }

  // ── Offscreen: download error ──
  else if (message.type === "HLS_ERROR") {
    const job = activeJobs.get(message.downloadId);
    const url = job?.url;
    if (job) { job.status = "error"; job.error = message.error; }
    if (message.tabId) refreshBadge(message.tabId);
    chrome.runtime.sendMessage({ ...message, url }).catch(() => {});
    clearKeepAliveIfIdle();
    closeOffscreenIfIdle();
  }

  return true;
});

/**
 * Triggers chrome.downloads.download for an assembled Blob URL and updates job state.
 * Shared between Chrome's offscreen document flow and Firefox's direct event-page flow.
 */
function triggerBlobDownload({ downloadId, tabId, blobUrl, filename, sizeBytes }) {
  const safeFilename = sanitizeDownloadFilename(filename);

  chrome.downloads.download({ url: blobUrl, filename: safeFilename, saveAs: false }, (dlId) => {
    const job = activeJobs.get(downloadId);

    if (chrome.runtime.lastError) {
      const err = chrome.runtime.lastError.message;
      if (job) { job.status = "error"; job.error = err; }
      chrome.runtime.sendMessage({ type: "HLS_ERROR", downloadId, tabId, url: job?.url, error: err }).catch(() => {});
    } else {
      if (job) {
        job.status = "completed";
        job.progress.percent = 100;
        job.sizeBytes = sizeBytes;
        job.chromeDownloadId = dlId;
      }
      chrome.runtime.sendMessage({ type: "HLS_COMPLETED", downloadId, tabId, url: job?.url, filename: safeFilename, sizeBytes }).catch(() => {});
      setTimeout(() => activeJobs.delete(downloadId), 8000);
    }

    refreshBadge(tabId);
    clearKeepAliveIfIdle();
    closeOffscreenIfIdle();
    setTimeout(() => { try { URL.revokeObjectURL(blobUrl); } catch {} }, 60000);
  });
}

/**
 * Runs HLS stream assembly directly inside the background event page (used on Firefox
 * where chrome.offscreen is unavailable and URL.createObjectURL is supported natively).
 */
async function startLocalHlsJob(job) {
  const { downloadId, tabId, url, filename, referer } = job;
  const abortController = new AbortController();
  localHlsAbortControllers.set(downloadId, abortController);

  try {
    if (typeof assembleHlsStream !== "function") {
      throw new Error("HLS downloader is not loaded in background context.");
    }

    const result = await assembleHlsStream(url, {
      referer,
      signal: abortController.signal,
      onProgress: (progress) => {
        job.progress = progress;
        refreshBadge(tabId);
        chrome.runtime.sendMessage({
          type: "HLS_PROGRESS_UPDATE",
          downloadId,
          tabId,
          url,
          progress
        }).catch(() => {});
      }
    });

    if (abortController.signal.aborted) return;

    if (!result.blob || result.blob.size === 0) {
      throw new Error("Assembled video file is empty (0 bytes received).");
    }

    const blobUrl = URL.createObjectURL(result.blob);
    triggerBlobDownload({
      downloadId,
      tabId,
      blobUrl,
      filename,
      sizeBytes: result.sizeBytes
    });
  } catch (err) {
    if (err.name === "AbortError" || abortController.signal.aborted) {
      job.status = "cancelled";
      activeJobs.delete(downloadId);
      if (tabId) refreshBadge(tabId);
      chrome.runtime.sendMessage({ type: "DOWNLOAD_CANCELLED", downloadId, tabId, url }).catch(() => {});
    } else {
      console.error("[Background HLS Download Error]:", err);
      job.status = "error";
      job.error = err.message;
      if (tabId) refreshBadge(tabId);
      chrome.runtime.sendMessage({ type: "HLS_ERROR", downloadId, tabId, url, error: err.message }).catch(() => {});
    }
    clearKeepAliveIfIdle();
  } finally {
    localHlsAbortControllers.delete(downloadId);
  }
}
