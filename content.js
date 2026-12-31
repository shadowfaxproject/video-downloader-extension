// content.js - Primary video detector (does not alter right-click behavior)

(() => {
  /**
   * Evaluates all <video> elements on the page and selects the primary / main video.
   */
  function detectVideos() {
    const videoElements = Array.from(document.querySelectorAll("video"));
    const candidates = [];

    videoElements.forEach((video, index) => {
      const rect = video.getBoundingClientRect();
      const isVisible = rect.width > 0 && rect.height > 0 && 
                        window.getComputedStyle(video).visibility !== "hidden" && 
                        window.getComputedStyle(video).display !== "none";

      // Collect all potential source URLs
      const directSources = new Set();
      const blobSources = new Set();

      function addSource(src) {
        if (!src) return;
        src = src.trim();
        if (src.startsWith("http://") || src.startsWith("https://") || src.startsWith("file://")) {
          directSources.add(src);
        } else if (src.startsWith("blob:")) {
          blobSources.add(src);
        } else if (src.startsWith("/")) {
          // Resolve relative URLs
          try {
            directSources.add(new URL(src, window.location.href).href);
          } catch {}
        }
      }

      if (video.currentSrc) addSource(video.currentSrc);
      if (video.src) addSource(video.src);

      video.querySelectorAll("source").forEach(s => {
        if (s.src) addSource(s.src);
      });

      const directArr = Array.from(directSources);
      const blobArr = Array.from(blobSources);

      if (directArr.length === 0 && blobArr.length === 0) return;

      // Prefer direct HTTP/HTTPS/file URL over blob URL
      const chosenUrl = directArr.length > 0 ? directArr[0] : blobArr[0];
      const isBlob = directArr.length === 0 && blobArr.length > 0;

      // Calculate priority score
      let score = 0;

      // Area score
      const area = rect.width * rect.height;
      score += Math.min(area / 1000, 500);

      // Active playback bonus
      if (!video.paused && video.currentTime > 0) {
        score += 300;
      }

      // Audio active bonus
      if (!video.muted && video.volume > 0) {
        score += 100;
      }

      // Duration: longer videos are more likely to be the main content
      if (video.duration && !isNaN(video.duration)) {
        if (video.duration > 30) score += 150;
        else if (video.duration > 5) score += 50;
      }

      // Standard user controls present
      if (video.controls) {
        score += 100;
      }

      candidates.push({
        id: `video-${index}`,
        url: chosenUrl,
        directUrl: directArr.length > 0 ? directArr[0] : null,
        isBlob: isBlob,
        allSources: directArr.concat(blobArr),
        score,
        width: video.videoWidth || Math.round(rect.width),
        height: video.videoHeight || Math.round(rect.height),
        duration: !isNaN(video.duration) ? Math.round(video.duration) : null,
        isPlaying: !video.paused && video.currentTime > 0,
        pageTitle: document.title || "Video"
      });
    });

    // Sort descending by score
    candidates.sort((a, b) => b.score - a.score);

    return {
      mainVideo: candidates.length > 0 ? candidates[0] : null,
      allVideos: candidates
    };
  }

  /**
   * Safely send a message to the extension background.
   * Returns false (instead of throwing) if the extension context has been
   * invalidated (e.g. the extension was reloaded while this tab was open).
   */
  function safeSendMessage(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => {});
    } catch (e) {
      // "Extension context invalidated" — ignore silently
    }
  }

  // Notify background script when any video begins playing
  document.addEventListener("play", (event) => {
    if (event.target && event.target.tagName === "VIDEO") {
      const result = detectVideos();
      if (result.mainVideo) {
        safeSendMessage({ type: "VIDEO_DETECTED", data: result });
      }
    }
  }, true);

  // Dynamic DOM observation for newly added video players/sources
  let scanDebounce = null;
  function triggerDetection() {
    if (scanDebounce) clearTimeout(scanDebounce);
    scanDebounce = setTimeout(() => {
      const result = detectVideos();
      if (result.mainVideo) {
        safeSendMessage({ type: "VIDEO_DETECTED", data: result });
      }
    }, 300);
  }

  try {
    const observer = new MutationObserver((mutations) => {
      let foundVideoChange = false;
      for (const m of mutations) {
        if (m.addedNodes && m.addedNodes.length > 0) {
          for (const node of m.addedNodes) {
            if (node.nodeType === 1) {
              if (node.tagName === "VIDEO" || node.tagName === "SOURCE" || (node.querySelector && node.querySelector("video, source"))) {
                foundVideoChange = true;
                break;
              }
            }
          }
        }
        if (m.type === "attributes" && (m.attributeName === "src" || m.attributeName === "currentSrc")) {
          foundVideoChange = true;
        }
        if (foundVideoChange) break;
      }
      if (foundVideoChange) triggerDetection();
    });

    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "currentSrc"]
    });
  } catch (err) {}

  // Listen for queries from popup or background script
  try {
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
      if (request.type === "GET_MAIN_VIDEO") {
        const result = detectVideos();
        sendResponse(result);
      }
      return true;
    });
  } catch (e) {
    // Extension context already invalidated — listener cannot be registered
  }

  // Initial detection when page is ready
  setTimeout(() => {
    const result = detectVideos();
    if (result.mainVideo) {
      safeSendMessage({ type: "VIDEO_DETECTED", data: result });
    }
  }, 1000);
})();
