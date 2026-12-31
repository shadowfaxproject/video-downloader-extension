// popup.js - Controls UI interaction, communicates with background downloader for single & multiple downloads

document.addEventListener("DOMContentLoaded", async () => {
  const loadingState = document.getElementById("loading-state");
  const emptyState = document.getElementById("empty-state");
  const detectedState = document.getElementById("detected-state");
  const statusBadge = document.getElementById("status-badge");
  const refreshBtn = document.getElementById("refresh-btn");

  const bgDownloadsSection = document.getElementById("bg-downloads-section");
  const bgDownloadsList = document.getElementById("bg-downloads-list");
  const bgDownloadsCount = document.getElementById("bg-downloads-count");
  const bgCancelAllBtn = document.getElementById("bg-cancel-all-btn");

  const filenameInput = document.getElementById("filename-input");
  const metaRes = document.getElementById("meta-res");
  const metaDuration = document.getElementById("meta-duration");
  const metaFormat = document.getElementById("meta-format");
  const videoQuality = document.getElementById("video-quality");

  const progressContainer = document.getElementById("progress-container");
  const progressLabel = document.getElementById("progress-label");
  const progressPercent = document.getElementById("progress-percent");
  const progressBarFill = document.getElementById("progress-bar-fill");
  const progressDetails = document.getElementById("progress-details");
  const cancelDownloadBtn = document.getElementById("cancel-download-btn");

  const downloadBtn = document.getElementById("download-btn");
  const copyUrlBtn = document.getElementById("copy-url-btn");
  const copyFfmpegBtn = document.getElementById("copy-ffmpeg-btn");
  const openTabBtn = document.getElementById("open-tab-btn");

  const secondarySection = document.getElementById("secondary-videos-section");
  const secondaryList = document.getElementById("secondary-list");
  const secondaryCount = document.getElementById("secondary-count");
  const downloadAllBtn = document.getElementById("download-all-btn");
  const cancelAllBtn = document.getElementById("cancel-all-btn");
  const toast = document.getElementById("toast");

  let activeVideo = null;
  let activeTab = null;
  let secondaryCandidates = [];

  // Track jobs: downloadId -> job
  const activeJobs = new Map();
  // Map url -> downloadId
  const urlToJobId = new Map();
  // Map downloadId -> url
  const jobIdToUrl = new Map();

  function showToast(message, isError = false) {
    toast.textContent = message;
    toast.style.background = isError ? "#ef4444" : "#10b981";
    toast.classList.remove("hidden");
    setTimeout(() => {
      toast.classList.add("hidden");
    }, 5000);
  }

  function formatDuration(seconds) {
    if (!seconds) return "--";
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}m ${secs.toString().padStart(2, "0")}s`;
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return null;
    const sizes = ["Bytes", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${sizes[i]}`;
  }

  function checkIsHls(url, isHlsFlag = false) {
    if (isHlsFlag) return true;
    return Boolean(url && url.match(/\.m3u8(\?.*)?$/i));
  }

  function isYouTubeVideoUrl(url) {
    if (!url) return false;
    try {
      const u = new URL(url);
      const host = u.hostname.replace(/^www\./, "");
      if (host === "youtu.be" && u.pathname.length > 1) return true;
      if ((host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com")) {
        return (u.pathname === "/watch" && u.searchParams.has("v")) ||
               u.pathname.startsWith("/shorts/") ||
               u.pathname.startsWith("/live/");
      }
      return false;
    } catch {
      return false;
    }
  }

  function getFileExtension(url, isHls = false) {
    if (isHls) return "mp4";
    try {
      const pathname = new URL(url).pathname;
      const match = pathname.match(/\.(mp4|webm|mkv|mov|m4v)(\?.*)?$/i);
      return match ? match[1].toUpperCase() : "MP4";
    } catch {
      return "MP4";
    }
  }

  function sanitizeFilename(title, ext = "mp4") {
    const clean = (title || "video")
      .replace(/[^a-zA-Z0-9_\-\s]/g, "_")
      .replace(/\s+/g, "_")
      .slice(0, 45);
    return `${clean}.${ext.toLowerCase()}`;
  }

  function getActiveDownloadingCount() {
    return [...activeJobs.values()].filter(j => j.status === "downloading").length;
  }

  function updateCancelAllBtnVisibility() {
    if (!cancelAllBtn) return;
    const count = getActiveDownloadingCount();
    if (count >= 2) {
      cancelAllBtn.classList.remove("hidden");
      cancelAllBtn.disabled = false;
      cancelAllBtn.textContent = `Cancel All (${count})`;
    } else {
      cancelAllBtn.classList.add("hidden");
    }
  }

  function updateBgDownloadsUI() {
    if (!bgDownloadsSection || !bgDownloadsList) return;
    const allDownloading = [...activeJobs.values()].filter(j => j.status === "downloading");

    // Background jobs are downloads that are not shown on the current page's main card or secondary list,
    // OR if the current page has no detected video (empty-state is active)
    const isCurrentPageEmpty = detectedState.classList.contains("hidden");
    const bgJobs = allDownloading.filter(job => {
      if (isCurrentPageEmpty) return true;
      const isMain = activeVideo && job.url === activeVideo.url;
      const isSecondary = secondaryCandidates.some(v => v.url === job.url);
      return !isMain && !isSecondary;
    });

    if (bgJobs.length > 0) {
      bgDownloadsSection.classList.remove("hidden");
      if (bgDownloadsCount) bgDownloadsCount.textContent = String(bgJobs.length);
      if (bgCancelAllBtn) {
        if (bgJobs.length >= 2) {
          bgCancelAllBtn.classList.remove("hidden");
        } else {
          bgCancelAllBtn.classList.add("hidden");
        }
      }
      bgDownloadsList.innerHTML = "";

      bgJobs.forEach(job => {
        const item = document.createElement("div");
        item.className = "bg-download-item";
        item.dataset.downloadId = job.downloadId;

        const mainRow = document.createElement("div");
        mainRow.className = "bg-download-main";

        const infoDiv = document.createElement("div");
        infoDiv.className = "bg-download-info";

        const filenameSpan = document.createElement("span");
        filenameSpan.className = "bg-download-filename";
        filenameSpan.title = job.filename || "Video stream";
        filenameSpan.textContent = job.filename || "Video stream";

        const statusSpan = document.createElement("span");
        statusSpan.className = "bg-download-status";
        const pct = `${job.progress?.percent || 0}%`;
        const sizeStr = job.progress?.bytes ? ` (${formatBytes(job.progress.bytes)})` : "";
        statusSpan.textContent = `${pct}${sizeStr}`;

        infoDiv.appendChild(filenameSpan);
        infoDiv.appendChild(statusSpan);

        const cancelBtn = document.createElement("button");
        cancelBtn.className = "btn btn-danger btn-mini";
        cancelBtn.type = "button";
        cancelBtn.textContent = "Cancel";

        cancelBtn.addEventListener("click", () => {
          cancelBtn.disabled = true;
          cancelBtn.textContent = "Cancelling...";
          chrome.runtime.sendMessage({
            type: "CANCEL_DOWNLOAD",
            downloadId: job.downloadId
          }, () => {
            activeJobs.delete(job.downloadId);
            if (job.url) urlToJobId.delete(job.url);
            jobIdToUrl.delete(job.downloadId);
            updateBgDownloadsUI();
            updateCancelAllBtnVisibility();
            showToast("Download cancelled.");
          });
        });

        mainRow.appendChild(infoDiv);
        mainRow.appendChild(cancelBtn);

        const progBar = document.createElement("div");
        progBar.className = "bg-progress-bar";
        const progFill = document.createElement("div");
        progFill.className = "bg-progress-fill";
        progFill.style.width = `${job.progress?.percent || 0}%`;
        progBar.appendChild(progFill);

        item.appendChild(mainRow);
        item.appendChild(progBar);
        bgDownloadsList.appendChild(item);
      });
    } else {
      bgDownloadsSection.classList.add("hidden");
    }
  }

  function resetMainProgressUI() {
    progressContainer.classList.add("hidden");
    progressBarFill.style.width = "0%";
    progressPercent.textContent = "0%";
    progressLabel.textContent = "Downloading...";
    progressDetails.textContent = "";
    downloadBtn.disabled = false;
    downloadBtn.style.opacity = "1";
    if (cancelDownloadBtn) {
      cancelDownloadBtn.classList.remove("hidden");
      cancelDownloadBtn.disabled = false;
      cancelDownloadBtn.textContent = "Cancel";
    }
  }

  function updateMainProgressUI(progress) {
    progressContainer.classList.remove("hidden");
    downloadBtn.disabled = true;
    downloadBtn.style.opacity = "0.7";
    if (cancelDownloadBtn) {
      cancelDownloadBtn.classList.remove("hidden");
      cancelDownloadBtn.disabled = false;
      cancelDownloadBtn.textContent = "Cancel";
    }
    const pct = `${progress.percent || 0}%`;
    progressPercent.textContent = pct;
    progressBarFill.style.width = pct;
    if (progress.stage === "init") {
      progressLabel.textContent = "Downloading stream header...";
    } else if (progress.stage === "ytdlp") {
      progressLabel.textContent = "Downloading via yt-dlp...";
      progressDetails.textContent = progress.detail || "Fetching stream...";
    } else {
      progressLabel.textContent = "Downloading in background...";
      const sizeStr = progress.bytes ? ` (${formatBytes(progress.bytes)})` : "";
      if (progress.total > 0 && progress.current !== undefined) {
        progressDetails.textContent = `${progress.current} / ${progress.total} segments${sizeStr}`;
      } else if (sizeStr) {
        progressDetails.textContent = sizeStr;
      }
    }
  }

  function completeMainProgressUI(sizeBytes, filename) {
    progressLabel.textContent = "Download complete!";
    progressPercent.textContent = "100%";
    progressBarFill.style.width = "100%";
    progressDetails.textContent = sizeBytes ? `Saved: ${formatBytes(sizeBytes)}` : "Saved to Downloads folder";
    downloadBtn.disabled = false;
    downloadBtn.style.opacity = "1";
    if (cancelDownloadBtn) cancelDownloadBtn.classList.add("hidden");
    setTimeout(() => {
      progressContainer.classList.add("hidden");
      if (cancelDownloadBtn) cancelDownloadBtn.classList.remove("hidden");
    }, 5000);
  }

  function errorMainProgressUI(errMessage) {
    progressLabel.textContent = "Download failed.";
    progressDetails.textContent = errMessage || "Error occurred";
    downloadBtn.disabled = false;
    downloadBtn.style.opacity = "1";
    if (cancelDownloadBtn) cancelDownloadBtn.classList.add("hidden");
  }

  function getSecondaryRowElement(url) {
    if (!url) return null;
    return secondaryList.querySelector(`.secondary-item[data-url="${CSS.escape(url)}"]`);
  }

  function updateSecondaryRowUI(url, status, progress = null, errorMessage = null) {
    const item = getSecondaryRowElement(url);
    if (!item) return;

    const dlBtn = item.querySelector(".secondary-dl-btn");
    const cancelBtn = item.querySelector(".secondary-cancel-btn");
    const progContainer = item.querySelector(".secondary-progress-container");
    const progFill = item.querySelector(".secondary-progress-fill");
    const statusSpan = item.querySelector(".secondary-item-status");

    if (status === "downloading") {
      if (dlBtn) dlBtn.classList.add("hidden");
      if (cancelBtn) {
        cancelBtn.classList.remove("hidden");
        cancelBtn.disabled = false;
        cancelBtn.textContent = "Cancel";
      }
      if (progContainer) progContainer.classList.remove("hidden");
      if (statusSpan) {
        statusSpan.classList.remove("hidden", "error", "success");
        const pct = progress ? `${progress.percent || 0}%` : "0%";
        const sizeStr = progress?.bytes ? ` (${formatBytes(progress.bytes)})` : "";
        statusSpan.textContent = `Downloading... ${pct}${sizeStr}`;
      }
      if (progFill) {
        progFill.classList.remove("success");
        progFill.style.width = progress ? `${progress.percent || 0}%` : "0%";
      }
    } else if (status === "completed") {
      if (cancelBtn) cancelBtn.classList.add("hidden");
      if (dlBtn) {
        dlBtn.classList.remove("hidden");
        dlBtn.disabled = false;
      }
      if (progContainer) progContainer.classList.remove("hidden");
      if (progFill) {
        progFill.classList.add("success");
        progFill.style.width = "100%";
      }
      if (statusSpan) {
        statusSpan.classList.remove("hidden", "error");
        statusSpan.classList.add("success");
        statusSpan.textContent = "Complete ✓";
      }
      setTimeout(() => {
        if (progContainer) progContainer.classList.add("hidden");
        if (statusSpan) statusSpan.classList.add("hidden");
        if (progFill) {
          progFill.classList.remove("success");
          progFill.style.width = "0%";
        }
      }, 5000);
    } else if (status === "error") {
      if (cancelBtn) cancelBtn.classList.add("hidden");
      if (dlBtn) {
        dlBtn.classList.remove("hidden");
        dlBtn.disabled = false;
      }
      if (progContainer) progContainer.classList.add("hidden");
      if (statusSpan) {
        statusSpan.classList.remove("hidden", "success");
        statusSpan.classList.add("error");
        statusSpan.textContent = errorMessage ? `Error: ${errorMessage}` : "Download failed";
      }
    } else if (status === "cancelled" || status === "idle") {
      if (cancelBtn) cancelBtn.classList.add("hidden");
      if (dlBtn) {
        dlBtn.classList.remove("hidden");
        dlBtn.disabled = false;
      }
      if (progContainer) progContainer.classList.add("hidden");
      if (statusSpan) statusSpan.classList.add("hidden");
      if (progFill) {
        progFill.classList.remove("success");
        progFill.style.width = "0%";
      }
    }
  }

  // Listen for real-time progress broadcasted by background service worker
  chrome.runtime.onMessage.addListener((msg) => {
    // Resolve URL from message or mapping
    const url = msg.url || jobIdToUrl.get(msg.downloadId) || (activeVideo && msg.downloadId === urlToJobId.get(activeVideo.url) ? activeVideo.url : null);
    if (msg.downloadId && url) {
      urlToJobId.set(url, msg.downloadId);
      jobIdToUrl.set(msg.downloadId, url);
    }

    if (msg.type === "HLS_PROGRESS_UPDATE" || msg.type === "DIRECT_PROGRESS_UPDATE") {
      let job = activeJobs.get(msg.downloadId);
      if (!job) {
        job = { downloadId: msg.downloadId, url, status: "downloading" };
        activeJobs.set(msg.downloadId, job);
      }
      job.status = "downloading";
      job.progress = msg.progress;

      if (activeVideo && url === activeVideo.url) {
        updateMainProgressUI(msg.progress);
      } else if (url) {
        updateSecondaryRowUI(url, "downloading", msg.progress);
      }
      updateBgDownloadsUI();
      updateCancelAllBtnVisibility();
    } else if (msg.type === "HLS_COMPLETED" || msg.type === "DOWNLOAD_COMPLETED") {
      if (activeVideo && url === activeVideo.url) {
        completeMainProgressUI(msg.sizeBytes, msg.filename);
      } else if (url) {
        updateSecondaryRowUI(url, "completed", { percent: 100 });
      }
      activeJobs.delete(msg.downloadId);
      if (url) urlToJobId.delete(url);
      updateBgDownloadsUI();
      updateCancelAllBtnVisibility();
      showToast(`Finished: ${msg.filename || "video"}!`);
    } else if (msg.type === "HLS_ERROR" || msg.type === "DOWNLOAD_ERROR") {
      if (activeVideo && url === activeVideo.url) {
        errorMainProgressUI(msg.error);
      } else if (url) {
        updateSecondaryRowUI(url, "error", null, msg.error);
      }
      activeJobs.delete(msg.downloadId);
      if (url) urlToJobId.delete(url);
      updateBgDownloadsUI();
      updateCancelAllBtnVisibility();
      showToast("Download error: " + (msg.error || "failed"), true);
    } else if (msg.type === "HLS_CANCELLED" || msg.type === "DOWNLOAD_CANCELLED") {
      if (msg.all) {
        resetMainProgressUI();
        secondaryCandidates.forEach(v => updateSecondaryRowUI(v.url, "cancelled"));
        activeJobs.clear();
        urlToJobId.clear();
        jobIdToUrl.clear();
      } else {
        if (activeVideo && url === activeVideo.url) {
          resetMainProgressUI();
        } else if (url) {
          updateSecondaryRowUI(url, "cancelled");
        }
        activeJobs.delete(msg.downloadId);
        if (url) urlToJobId.delete(url);
      }
      updateBgDownloadsUI();
      updateCancelAllBtnVisibility();
      showToast("Download cancelled.");
    } else if (msg.type === "MEDIA_DETECTED" || msg.type === "VIDEO_DETECTED") {
      // Real-time notification: a new stream was sniffed by background or detected in DOM
      if (activeTab && (msg.tabId === activeTab.id || !msg.tabId)) {
        loadVideos(false);
      }
    }
  });

  async function loadVideos(showSpinner = true) {
    if (showSpinner) {
      loadingState.classList.remove("hidden");
      emptyState.classList.add("hidden");
      detectedState.classList.add("hidden");
      progressContainer.classList.add("hidden");
      statusBadge.textContent = "Scanning...";
      statusBadge.className = "badge";
    }

    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tabs || tabs.length === 0) {
      loadingState.classList.add("hidden");
      emptyState.classList.remove("hidden");
      return;
    }

    activeTab = tabs[0];

    // Check existing active downloads from background worker (across all tabs!)
    try {
      const statusRes = await chrome.runtime.sendMessage({
        type: "GET_ALL_JOBS"
      });
      if (statusRes?.jobs && Array.isArray(statusRes.jobs)) {
        for (const j of statusRes.jobs) {
          activeJobs.set(j.downloadId, j);
          if (j.url) {
            urlToJobId.set(j.url, j.downloadId);
            jobIdToUrl.set(j.downloadId, j.url);
          }
        }
      }
    } catch (err) {
      console.warn("[Popup] Could not query background download jobs:", err);
    }

    // 1. Query DOM video detector from content script
    let domResult = null;
    try {
      domResult = await chrome.tabs.sendMessage(activeTab.id, { type: "GET_MAIN_VIDEO" });
    } catch (err) {
      console.warn("[Popup] Content script not reachable:", err);
    }

    // 2. Query network sniffed videos from background script (poll up to 4 attempts with short intervals)
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    let networkVideos = [];
    const maxAttempts = (domResult?.mainVideo && domResult.mainVideo.directUrl) ? 1 : 4;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const netResult = await chrome.runtime.sendMessage({
          type: "GET_NETWORK_VIDEOS",
          tabId: activeTab.id
        });
        networkVideos = netResult?.videos || [];
      } catch (err) {
        console.warn("[Popup] Could not query background script:", err);
      }
      if (networkVideos.length > 0 || attempt === maxAttempts - 1) break;
      if (showSpinner) statusBadge.textContent = "Waiting for stream...";
      await sleep(350);
    }

    loadingState.classList.add("hidden");

    let mainCandidate = null;
    const isYouTube = isYouTubeVideoUrl(activeTab.url);

    if (isYouTube) {
      mainCandidate = {
        url: activeTab.url,
        pageTitle: (domResult?.mainVideo?.pageTitle || activeTab.title || "YouTube Video").replace(/\s*-\s*YouTube$/i, ""),
        width: domResult?.mainVideo?.width || null,
        height: domResult?.mainVideo?.height || null,
        duration: domResult?.mainVideo?.duration || null,
        isHls: false,
        isYouTube: true,
        isBlob: false
      };
    } else if (domResult?.mainVideo && domResult.mainVideo.directUrl) {
      const domUrl = domResult.mainVideo.directUrl;
      const isHls = checkIsHls(domUrl);
      mainCandidate = {
        url: domUrl,
        pageTitle: domResult.mainVideo.pageTitle || activeTab.title,
        width: domResult.mainVideo.width,
        height: domResult.mainVideo.height,
        duration: domResult.mainVideo.duration,
        isHls: isHls,
        isBlob: false
      };
    } else if (networkVideos.length > 0) {
      const nonSegment = networkVideos.find(n => !n.isSegment);
      const topNetVideo = nonSegment || networkVideos[0];
      const isHls = checkIsHls(topNetVideo.url, topNetVideo.isHls);

      mainCandidate = {
        url: topNetVideo.url,
        pageTitle: activeTab.title || "Video",
        width: domResult?.mainVideo?.width || null,
        height: domResult?.mainVideo?.height || null,
        duration: domResult?.mainVideo?.duration || null,
        sizeBytes: topNetVideo.sizeBytes,
        isHls: isHls,
        isBlob: false
      };
    } else if (domResult?.mainVideo) {
      const isHls = checkIsHls(domResult.mainVideo.url);
      mainCandidate = {
        url: domResult.mainVideo.url,
        pageTitle: domResult.mainVideo.pageTitle || activeTab.title,
        width: domResult.mainVideo.width,
        height: domResult.mainVideo.height,
        duration: domResult.mainVideo.duration,
        isHls: isHls,
        isBlob: domResult.mainVideo.isBlob
      };
    }

    if (!mainCandidate) {
      statusBadge.textContent = "No Video";
      emptyState.classList.remove("hidden");
      updateBgDownloadsUI();
      updateCancelAllBtnVisibility();
      return;
    }

    activeVideo = mainCandidate;
    statusBadge.textContent = "Detected";
    statusBadge.className = "badge success";
    detectedState.classList.remove("hidden");

    const isHls = activeVideo.isHls;
    const isYt = Boolean(activeVideo.isYouTube);
    const ext = (isHls || isYt) ? "mp4" : getFileExtension(activeVideo.url).toLowerCase();

    metaFormat.textContent = isYt ? "YouTube (yt-dlp)" : (isHls ? "HLS Stream" : ext.toUpperCase());
    filenameInput.value = sanitizeFilename(activeVideo.pageTitle, ext);

    if (isYt) {
      copyFfmpegBtn.classList.add("hidden");
      downloadBtn.disabled = false;
      downloadBtn.style.opacity = "1";
      downloadBtn.innerHTML = `
        <svg class="btn-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
          <polyline points="7 10 12 15 17 10"></polyline>
          <line x1="12" y1="15" x2="12" y2="3"></line>
        </svg>
        Download via yt-dlp (Best MP4)
      `;
    } else if (isHls) {
      copyFfmpegBtn.classList.remove("hidden");
      downloadBtn.innerHTML = `
        <svg class="btn-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
          <polyline points="7 10 12 15 17 10"></polyline>
          <line x1="12" y1="15" x2="12" y2="3"></line>
        </svg>
        Download & Assemble Video
      `;
    } else {
      copyFfmpegBtn.classList.add("hidden");
      downloadBtn.innerHTML = `
        <svg class="btn-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
          <polyline points="7 10 12 15 17 10"></polyline>
          <line x1="12" y1="15" x2="12" y2="3"></line>
        </svg>
        Download Video
      `;
    }

    if (activeVideo.width && activeVideo.height) {
      metaRes.textContent = `${activeVideo.width}×${activeVideo.height}`;
      videoQuality.textContent = activeVideo.height >= 720 ? `${activeVideo.height}p` : "SD";
    } else if (activeVideo.sizeBytes) {
      metaRes.textContent = formatBytes(activeVideo.sizeBytes);
      videoQuality.textContent = ext.toUpperCase();
    } else {
      metaRes.textContent = isHls ? "Adaptive" : "Auto";
      videoQuality.textContent = isHls ? "HLS" : ext.toUpperCase();
    }

    metaDuration.textContent = formatDuration(activeVideo.duration);

    if (activeVideo.isBlob && !activeVideo.isHls && !activeVideo.isYouTube) {
      downloadBtn.disabled = true;
      downloadBtn.style.opacity = "0.6";
      showToast("Play the video for a few seconds to capture the stream.", true);
    }

    // Check if main video is actively downloading
    const mainJobId = urlToJobId.get(activeVideo.url);
    if (mainJobId && activeJobs.has(mainJobId)) {
      const job = activeJobs.get(mainJobId);
      if (job.status === "downloading") {
        updateMainProgressUI(job.progress);
      }
    }

    // Deduplicate and prepare secondary candidates
    const seenUrls = new Set([activeVideo.url]);
    secondaryCandidates = [];

    (domResult?.allVideos || []).forEach(v => {
      const directOrChosen = v.directUrl || v.url;
      if (directOrChosen && !seenUrls.has(directOrChosen)) {
        seenUrls.add(directOrChosen);
        secondaryCandidates.push({
          url: directOrChosen,
          isHls: checkIsHls(directOrChosen),
          pageTitle: v.pageTitle || activeTab.title,
          duration: v.duration
        });
      }
    });

    networkVideos.forEach(n => {
      if (n.url && !seenUrls.has(n.url) && !n.isSegment) {
        seenUrls.add(n.url);
        secondaryCandidates.push({
          url: n.url,
          isHls: checkIsHls(n.url, n.isHls),
          sizeBytes: n.sizeBytes,
          pageTitle: activeTab.title
        });
      }
    });

    renderSecondaryVideos();
    updateBgDownloadsUI();
    updateCancelAllBtnVisibility();
  }

  function renderSecondaryVideos() {
    if (secondaryCandidates.length > 0) {
      secondarySection.classList.remove("hidden");
      secondaryCount.textContent = secondaryCandidates.length;
      secondaryList.innerHTML = "";

      secondaryCandidates.forEach((vid, idx) => {
        const item = document.createElement("div");
        item.className = "secondary-item";
        item.dataset.url = vid.url;

        const mainRow = document.createElement("div");
        mainRow.className = "secondary-item-main";

        const infoDiv = document.createElement("div");
        infoDiv.className = "secondary-item-info";

        const titleSpan = document.createElement("span");
        titleSpan.className = "secondary-item-title";
        const vidExt = vid.isHls ? "HLS Stream" : getFileExtension(vid.url);
        const sizeInfo = vid.sizeBytes ? ` (${formatBytes(vid.sizeBytes)})` : "";
        titleSpan.textContent = `#${idx + 2} ${vidExt}${sizeInfo}`;

        const statusSpan = document.createElement("span");
        statusSpan.className = "secondary-item-status hidden";

        infoDiv.appendChild(titleSpan);
        infoDiv.appendChild(statusSpan);

        const actionsDiv = document.createElement("div");
        actionsDiv.className = "secondary-item-actions";

        const dlBtn = document.createElement("button");
        dlBtn.className = "btn btn-secondary btn-mini secondary-dl-btn";
        dlBtn.textContent = vid.isHls ? "Assemble" : "Download";

        const cancelBtn = document.createElement("button");
        cancelBtn.className = "btn btn-danger btn-mini secondary-cancel-btn hidden";
        cancelBtn.textContent = "Cancel";

        actionsDiv.appendChild(dlBtn);
        actionsDiv.appendChild(cancelBtn);

        mainRow.appendChild(infoDiv);
        mainRow.appendChild(actionsDiv);

        const progCont = document.createElement("div");
        progCont.className = "secondary-progress-container hidden";
        const progBar = document.createElement("div");
        progBar.className = "secondary-progress-bar";
        const progFill = document.createElement("div");
        progFill.className = "secondary-progress-fill";
        progBar.appendChild(progFill);
        progCont.appendChild(progBar);

        item.appendChild(mainRow);
        item.appendChild(progCont);
        secondaryList.appendChild(item);

        // Restore in-progress state if already downloading
        const existingJobId = urlToJobId.get(vid.url);
        if (existingJobId && activeJobs.has(existingJobId)) {
          const job = activeJobs.get(existingJobId);
          if (job.status === "downloading") {
            updateSecondaryRowUI(vid.url, "downloading", job.progress);
          } else if (job.status === "completed") {
            updateSecondaryRowUI(vid.url, "completed", { percent: 100 });
          }
        }

        // Listener for downloading secondary video
        dlBtn.addEventListener("click", () => {
          const ext = vid.isHls ? "mp4" : getFileExtension(vid.url).toLowerCase();
          const baseName = sanitizeFilename(activeTab.title || "video", ext).replace(/\.[^/.]+$/, "");
          const targetFilename = `${baseName}_part${idx + 2}.${ext}`;
          if (vid.isHls) {
            startHlsBackgroundDownload(vid.url, targetFilename, false);
          } else {
            triggerDirectDownload(vid.url, targetFilename, false);
          }
        });

        // Listener for cancelling secondary video
        cancelBtn.addEventListener("click", () => {
          const dlId = urlToJobId.get(vid.url);
          cancelBtn.disabled = true;
          cancelBtn.textContent = "Cancelling...";
          chrome.runtime.sendMessage({
            type: "CANCEL_DOWNLOAD",
            downloadId: dlId,
            tabId: activeTab.id
          }, () => {
            updateSecondaryRowUI(vid.url, "cancelled");
            if (dlId) {
              activeJobs.delete(dlId);
              jobIdToUrl.delete(dlId);
            }
            urlToJobId.delete(vid.url);
            updateBgDownloadsUI();
            updateCancelAllBtnVisibility();
            showToast("Download cancelled.");
          });
        });
      });
    } else {
      secondarySection.classList.add("hidden");
    }
  }

  function triggerDirectDownload(url, filename, isMain = true) {
    if (isMain) {
      downloadBtn.disabled = true;
      downloadBtn.style.opacity = "0.7";
      progressContainer.classList.remove("hidden");
      if (cancelDownloadBtn) {
        cancelDownloadBtn.classList.remove("hidden");
        cancelDownloadBtn.disabled = false;
        cancelDownloadBtn.textContent = "Cancel";
      }
      progressLabel.textContent = "Connecting...";
      progressPercent.textContent = "0%";
      progressBarFill.style.width = "0%";
      progressDetails.textContent = "Starting direct download...";
    } else {
      updateSecondaryRowUI(url, "downloading", { percent: 0 });
    }

    showToast("Starting download...");

    chrome.runtime.sendMessage(
      {
        type: "DOWNLOAD_VIDEO",
        url: url,
        filename: filename,
        referer: activeTab ? activeTab.url : null,
        tabId: activeTab ? activeTab.id : null
      },
      (response) => {
        if (response && response.success) {
          const dlId = response.downloadId;
          const job = {
            downloadId: dlId,
            url,
            filename,
            type: "direct",
            status: "downloading",
            progress: { percent: 0, bytes: 0 }
          };
          activeJobs.set(dlId, job);
          urlToJobId.set(url, dlId);
          jobIdToUrl.set(dlId, url);
          updateBgDownloadsUI();
          updateCancelAllBtnVisibility();
          showToast("Download launched in Chrome!");
        } else {
          if (isMain) {
            resetMainProgressUI();
          } else {
            updateSecondaryRowUI(url, "error", null, response?.error);
          }
          showToast(response?.error || "Download failed. Check connection.", true);
        }
      }
    );
  }

  function startHlsBackgroundDownload(m3u8Url, targetFilename, isMain = true) {
    console.log("[Popup] startHlsBackgroundDownload url:", m3u8Url, "filename:", targetFilename, "isMain:", isMain);
    if (isMain) {
      downloadBtn.disabled = true;
      downloadBtn.style.opacity = "0.7";
      progressContainer.classList.remove("hidden");
      if (cancelDownloadBtn) {
        cancelDownloadBtn.classList.remove("hidden");
        cancelDownloadBtn.disabled = false;
        cancelDownloadBtn.textContent = "Cancel";
      }
      progressLabel.textContent = "Starting background download...";
      progressPercent.textContent = "0%";
      progressBarFill.style.width = "0%";
      progressDetails.textContent = "Connecting to HLS stream...";
    } else {
      updateSecondaryRowUI(m3u8Url, "downloading", { percent: 0 });
    }

    showToast("Download running in background! Safe to switch tabs or windows.");

    chrome.runtime.sendMessage(
      {
        type: "START_HLS_DOWNLOAD",
        tabId: activeTab.id,
        url: m3u8Url,
        filename: targetFilename,
        referer: activeTab ? activeTab.url : null
      },
      (response) => {
        if (chrome.runtime.lastError) {
          const err = chrome.runtime.lastError.message;
          if (isMain) {
            resetMainProgressUI();
          } else {
            updateSecondaryRowUI(m3u8Url, "error", null, err);
          }
          showToast("Could not start background job: " + err, true);
          return;
        }
        if (response?.success) {
          const dlId = response.downloadId;
          const job = {
            downloadId: dlId,
            url: m3u8Url,
            filename: targetFilename,
            type: "hls",
            status: "downloading",
            progress: { percent: 0, bytes: 0 }
          };
          activeJobs.set(dlId, job);
          urlToJobId.set(m3u8Url, dlId);
          jobIdToUrl.set(dlId, m3u8Url);
          updateBgDownloadsUI();
          updateCancelAllBtnVisibility();
        } else {
          if (isMain) {
            resetMainProgressUI();
          } else {
            updateSecondaryRowUI(m3u8Url, "error", null, response?.error);
          }
          showToast(response?.error || "Could not start background job.", true);
        }
      }
    );
  }

  // Cancel main download button listener
  if (cancelDownloadBtn) {
    cancelDownloadBtn.addEventListener("click", () => {
      if (!activeVideo) return;
      const dlId = urlToJobId.get(activeVideo.url);
      cancelDownloadBtn.disabled = true;
      cancelDownloadBtn.textContent = "Cancelling...";
      progressLabel.textContent = "Cancelling download...";

      chrome.runtime.sendMessage(
        {
          type: "CANCEL_DOWNLOAD",
          downloadId: dlId
        },
        () => {
          resetMainProgressUI();
          if (dlId) {
            activeJobs.delete(dlId);
            jobIdToUrl.delete(dlId);
          }
          urlToJobId.delete(activeVideo.url);
          updateBgDownloadsUI();
          updateCancelAllBtnVisibility();
          showToast("Download cancelled.");
        }
      );
    });
  }

  // Download All button listener
  if (downloadAllBtn) {
    downloadAllBtn.addEventListener("click", () => {
      let startedCount = 0;

      // 1. Download main video if not currently downloading
      if (activeVideo && activeVideo.url && (!activeVideo.isBlob || activeVideo.isHls)) {
        const mainJobId = urlToJobId.get(activeVideo.url);
        const isMainDownloading = mainJobId && activeJobs.get(mainJobId)?.status === "downloading";
        if (!isMainDownloading) {
          const ext = activeVideo.isHls ? "mp4" : getFileExtension(activeVideo.url).toLowerCase();
          const filename = filenameInput.value.trim() || sanitizeFilename(activeVideo.pageTitle, ext);
          if (activeVideo.isHls) {
            startHlsBackgroundDownload(activeVideo.url, filename, true);
          } else {
            triggerDirectDownload(activeVideo.url, filename, true);
          }
          startedCount++;
        }
      }

      // 2. Download all secondary videos that are not currently downloading
      secondaryCandidates.forEach((vid, idx) => {
        const secJobId = urlToJobId.get(vid.url);
        const isSecDownloading = secJobId && activeJobs.get(secJobId)?.status === "downloading";
        if (!isSecDownloading) {
          const ext = vid.isHls ? "mp4" : getFileExtension(vid.url).toLowerCase();
          const baseName = sanitizeFilename(activeTab.title || "video", ext).replace(/\.[^/.]+$/, "");
          const targetFilename = `${baseName}_part${idx + 2}.${ext}`;
          if (vid.isHls) {
            startHlsBackgroundDownload(vid.url, targetFilename, false);
          } else {
            triggerDirectDownload(vid.url, targetFilename, false);
          }
          startedCount++;
        }
      });

      if (startedCount > 0) {
        showToast(`Started ${startedCount} download${startedCount > 1 ? "s" : ""}!`);
      } else {
        showToast("All videos are already downloading.");
      }
    });
  }

  // Cancel All button listener (for secondary section)
  if (cancelAllBtn) {
    cancelAllBtn.addEventListener("click", () => {
      cancelAllBtn.disabled = true;
      cancelAllBtn.textContent = "Cancelling...";
      chrome.runtime.sendMessage(
        {
          type: "CANCEL_DOWNLOAD",
          downloadId: "all"
        },
        () => {
          resetMainProgressUI();
          secondaryCandidates.forEach(v => updateSecondaryRowUI(v.url, "cancelled"));
          activeJobs.clear();
          urlToJobId.clear();
          jobIdToUrl.clear();
          updateBgDownloadsUI();
          updateCancelAllBtnVisibility();
          cancelAllBtn.disabled = false;
          cancelAllBtn.textContent = "Cancel All";
          showToast("All downloads cancelled.");
        }
      );
    });
  }

  // Cancel All button listener (for background downloads section)
  if (bgCancelAllBtn) {
    bgCancelAllBtn.addEventListener("click", () => {
      bgCancelAllBtn.disabled = true;
      bgCancelAllBtn.textContent = "Cancelling...";
      chrome.runtime.sendMessage(
        {
          type: "CANCEL_DOWNLOAD",
          downloadId: "all"
        },
        () => {
          resetMainProgressUI();
          secondaryCandidates.forEach(v => updateSecondaryRowUI(v.url, "cancelled"));
          activeJobs.clear();
          urlToJobId.clear();
          jobIdToUrl.clear();
          updateBgDownloadsUI();
          updateCancelAllBtnVisibility();
          bgCancelAllBtn.disabled = false;
          bgCancelAllBtn.textContent = "Cancel All";
          showToast("All downloads cancelled.");
        }
      );
    });
  }

  function startYtdlpBackgroundDownload(pageUrl, targetFilename) {
    downloadBtn.disabled = true;
    downloadBtn.style.opacity = "0.7";
    progressContainer.classList.remove("hidden");
    if (cancelDownloadBtn) {
      cancelDownloadBtn.classList.remove("hidden");
      cancelDownloadBtn.disabled = false;
      cancelDownloadBtn.textContent = "Cancel";
    }
    progressLabel.textContent = "Downloading via yt-dlp...";
    progressPercent.textContent = "0%";
    progressBarFill.style.width = "0%";
    progressDetails.textContent = "Starting yt-dlp with browser cookies...";

    showToast("Downloading YouTube video via yt-dlp in background!");

    chrome.runtime.sendMessage(
      {
        type: "START_YTDLP_DOWNLOAD",
        tabId: activeTab.id,
        url: pageUrl,
        filename: targetFilename,
        cookieStoreId: activeTab.cookieStoreId || null
      },
      (response) => {
        if (chrome.runtime.lastError || !response?.success) {
          const err = chrome.runtime.lastError?.message || response?.error || "Could not start yt-dlp.";
          resetMainProgressUI();
          showToast(err, true);
          return;
        }
        const dlId = response.downloadId;
        activeJobs.set(dlId, {
          downloadId: dlId,
          url: pageUrl,
          filename: targetFilename,
          type: "ytdlp",
          status: "downloading",
          progress: { percent: 0, bytes: 0, stage: "ytdlp" }
        });
        urlToJobId.set(pageUrl, dlId);
        jobIdToUrl.set(dlId, pageUrl);
        updateBgDownloadsUI();
        updateCancelAllBtnVisibility();
      }
    );
  }

  // Main video download button listener
  downloadBtn.addEventListener("click", () => {
    if (!activeVideo || !activeVideo.url) return;
    const filename = filenameInput.value.trim() || "video.mp4";
    console.log("[Popup] Download clicked. isHls:", activeVideo.isHls, "isYouTube:", activeVideo.isYouTube, "filename:", filename, "url:", activeVideo.url);

    if (activeVideo.isYouTube) {
      startYtdlpBackgroundDownload(activeVideo.url, filename);
    } else if (activeVideo.isHls) {
      startHlsBackgroundDownload(activeVideo.url, filename, true);
    } else {
      triggerDirectDownload(activeVideo.url, filename, true);
    }
  });

  copyUrlBtn.addEventListener("click", async () => {
    if (!activeVideo || !activeVideo.url) return;
    try {
      await navigator.clipboard.writeText(activeVideo.url);
      showToast("Video URL copied!");
    } catch {
      showToast("Could not copy URL", true);
    }
  });

  copyFfmpegBtn.addEventListener("click", async () => {
    if (!activeVideo || !activeVideo.url) return;
    const outName = (filenameInput.value.trim() || "video").replace(/\.[^/.]+$/, "") + ".mp4";
    const refHeader = activeTab ? ` -headers "Referer: ${activeTab.url}"` : "";
    const cmd = `ffmpeg${refHeader} -i "${activeVideo.url}" -c copy -bsf:a aac_adtstoasc "${outName}"`;
    try {
      await navigator.clipboard.writeText(cmd);
      showToast("FFmpeg command copied!");
    } catch {
      showToast("Failed to copy command", true);
    }
  });

  openTabBtn.addEventListener("click", () => {
    if (!activeVideo || !activeVideo.url) return;
    chrome.tabs.create({ url: activeVideo.url });
  });

  refreshBtn.addEventListener("click", () => {
    loadVideos();
  });

  // Initial scan
  loadVideos();
});