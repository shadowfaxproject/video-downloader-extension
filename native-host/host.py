#!/usr/bin/env python3
"""Native messaging host for Main Video Downloader (yt-dlp + ffmpeg)."""

import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading

# GUI browsers on macOS launch with a minimal PATH; include Homebrew & local bins.
EXTRA_PATHS = ["/opt/homebrew/bin", "/usr/local/bin", os.path.expanduser("~/.local/bin")]
os.environ["PATH"] = os.pathsep.join(EXTRA_PATHS + [os.environ.get("PATH", "")])

STDOUT_LOCK = threading.Lock()
PROGRESS_RE = re.compile(r"\[download\]\s+(\d+(?:\.\d+)?)%\s*(.*)")


def send_message(payload):
    """Send a length-prefixed JSON message to stdout."""
    data = json.dumps(payload).encode("utf-8")
    header = struct.pack("<I", len(data))
    with STDOUT_LOCK:
        sys.stdout.buffer.write(header)
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


def read_message():
    """Read one length-prefixed JSON message from stdin. Returns None on EOF."""
    raw_len = sys.stdin.buffer.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    raw_msg = sys.stdin.buffer.read(msg_len)
    if not raw_msg:
        return None
    return json.loads(raw_msg.decode("utf-8"))


def sanitize_filename(name):
    """Sanitize base filename without extension."""
    base = re.sub(r'[\\/:*?"<>|]', "_", (name or "video").strip())
    base = re.sub(r"\.(mp4|webm|mkv|mov|m4v|ts|m3u8)$", "", base, flags=re.IGNORECASE)
    return base[:80] or "video"


def run_download(msg, active_proc_ref):
    """Run yt-dlp in a background thread and stream progress back to the extension."""
    url = msg.get("url")
    browser = msg.get("browser", "firefox")
    if browser not in ("firefox", "chrome", "chromium", "brave", "edge", "safari"):
        browser = "firefox"

    ytdlp = shutil.which("yt-dlp")
    if not ytdlp:
        send_message({
            "type": "error",
            "error": "yt-dlp is not installed. Run: brew install yt-dlp"
        })
        return

    ffmpeg = shutil.which("ffmpeg")
    downloads_dir = os.path.expanduser("~/Downloads")
    os.makedirs(downloads_dir, exist_ok=True)
    base_name = sanitize_filename(msg.get("filename"))
    out_template = os.path.join(downloads_dir, f"{base_name}.%(ext)s")

    cookie_file = None
    cookies_txt = msg.get("cookiesTxt") or ""
    if cookies_txt.strip():
        fd, cookie_file = tempfile.mkstemp(prefix="mvd_cookies_", suffix=".txt")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(cookies_txt)

    cmd = [
        ytdlp,
        "--no-playlist",
        *(["--cookies", cookie_file] if cookie_file else ["--cookies-from-browser", browser]),
        "-f", "bv*+ba/b",
        "--merge-output-format", "mp4",
        "--newline",
        "--progress",
        "-o", out_template,
    ]
    if ffmpeg:
        cmd.extend(["--ffmpeg-location", os.path.dirname(ffmpeg)])
    cmd.append(url)

    send_message({"type": "progress", "percent": 0, "detail": "Starting yt-dlp..."})

    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1
        )
        active_proc_ref["proc"] = proc

        last_lines = []
        last_pct = -1
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            last_lines.append(line)
            if len(last_lines) > 12:
                last_lines.pop(0)

            m = PROGRESS_RE.search(line)
            if m:
                pct = int(float(m.group(1)))
                detail = m.group(2).strip()
                if pct != last_pct:
                    last_pct = pct
                    send_message({"type": "progress", "percent": pct, "detail": detail})
            elif line.startswith("[Merger]") or line.startswith("[Fixup"):
                send_message({"type": "progress", "percent": 99, "detail": "Muxing audio & video..."})

        rc = proc.wait()
        active_proc_ref["proc"] = None

        if active_proc_ref.get("cancelled"):
            send_message({"type": "cancelled"})
            return

        if rc == 0:
            final_path = os.path.join(downloads_dir, f"{base_name}.mp4")
            size_bytes = os.path.getsize(final_path) if os.path.exists(final_path) else 0
            send_message({
                "type": "completed",
                "filename": f"{base_name}.mp4",
                "filepath": final_path,
                "sizeBytes": size_bytes
            })
        else:
            err_detail = "\n".join(last_lines[-3:]) or f"yt-dlp exited with code {rc}"
            send_message({"type": "error", "error": err_detail})
    except Exception as exc:
        active_proc_ref["proc"] = None
        send_message({"type": "error", "error": str(exc)})
    finally:
        if cookie_file and os.path.exists(cookie_file):
            try:
                os.remove(cookie_file)
            except OSError:
                pass


def main():
    active_proc_ref = {"proc": None, "cancelled": False}

    while True:
        msg = read_message()
        if msg is None:
            break

        action = msg.get("action")
        if action == "ping":
            send_message({
                "type": "pong",
                "ytdlp": shutil.which("yt-dlp"),
                "ffmpeg": shutil.which("ffmpeg")
            })
        elif action == "download":
            active_proc_ref["cancelled"] = False
            t = threading.Thread(target=run_download, args=(msg, active_proc_ref), daemon=True)
            t.start()
        elif action == "cancel":
            active_proc_ref["cancelled"] = True
            proc = active_proc_ref.get("proc")
            if proc and proc.poll() is None:
                proc.terminate()
            else:
                send_message({"type": "cancelled"})


if __name__ == "__main__":
    main()
