"""One supervisor per installation. Only operates on its own subprocess handles."""
import json
import os
import random
import re
import secrets
import signal
import socket
import subprocess
import tempfile
import threading
import time
from collections import deque
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlsplit

from store import FF, ROOT, audit, db

DELAYS = (5, 15, 45)
CONNECT_TIMEOUT = 20
SEND_TIMEOUT = 60
FINISH_TIMEOUT = 20
MAX_AUDIO_OVERRUN = 2
AUDIO_LOOP_SEGMENTS = 128
FINISHING = "已到片尾，正在关闭连接"
FFMPEG_DIAGNOSTIC = re.compile(r"^(?:\[[^\]]+\] )?\[(warning|error|fatal|panic)\] (.*)$")
STREAM_URL = re.compile(r"[a-z][a-z0-9+.-]*://[^\s'\"<>]+", re.IGNORECASE)
closing = threading.Event()
owner = secrets.token_hex(8)
active = {}
query = """SELECT o.*,j.loop,j.recover,t.destination,m.digest FROM outputs o
           JOIN jobs j ON j.id=o.job JOIN targets t ON t.id=o.target
           JOIN media m ON m.id=COALESCE(o.media,j.media)"""


def lock():
    handle = (ROOT / "supervisor.lock").open("a+b")
    if os.name == "nt":
        import msvcrt
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    return handle


def terminate(p):
    if p is not None and p.poll() is None:
        p.terminate()
        try:
            p.wait(timeout=2)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait(timeout=3)


def video_window(media):
    """Limit exceptional audio tails to the end of the video on the streaming timeline."""
    try:
        probe = subprocess.run([os.environ.get("FFPROBE_PATH", "ffprobe"), "-v", "error", "-protocol_whitelist", "file",
                                "-f", "mov", "-show_entries", "format=start_time:stream=codec_type,start_time,duration",
                                "-of", "json", str(media)], capture_output=True, check=True, timeout=2)
        metadata = json.loads(probe.stdout)
        video = next(track for track in metadata["streams"] if track["codec_type"] == "video")
        audio = next(track for track in metadata["streams"] if track["codec_type"] == "audio")
        video_end = float(video["start_time"]) + float(video["duration"])
        audio_end = float(audio["start_time"]) + float(audio["duration"])
        duration = video_end - float(metadata["format"].get("start_time", 0))
        if duration > 0 and audio_end - video_end > MAX_AUDIO_OVERRUN:
            return video_end, duration
    except (OSError, subprocess.SubprocessError, KeyError, ValueError, TypeError, StopIteration):
        pass
    return None


class Run:
    def __init__(self):
        self.tx = self.rx = None
        self.sample = (0, 0, 0, None)
        self.received = 0
        self.permanent = False
        self.last = time.monotonic()
        self.finished_muxing = None
        self.diagnostics = deque(maxlen=16)
        self.send_readers = []
        self.redactions = ()
        self.audio_playlist = None

    def read(self, proc, receiver):
        duration = size = 0
        for line in proc.stdout:
            key, _, value = line.strip().partition("=")
            if key == "out_time_us" and value.isdigit():
                duration = int(value) / 1000000
            if key == "total_size" and value.isdigit():
                size = int(value)
            if key == "progress" and duration > 0:
                if receiver:
                    self.received = time.time()
                else:
                    prev, count, stamp, rate = self.sample
                    if duration > prev or size > count:
                        now = time.time()
                        rate = round((size-count)*8 / max(0.01, now-stamp)/1000) if stamp and size > count else None
                        self.last = time.monotonic()
                        self.sample = (max(duration, prev), max(size, count), now, rate)

    def errors(self, proc, receiver, observe_finish):
        for line in proc.stderr:
            # FFmpeg announces the last muxed packet before closing the output connection.
            if observe_finish and line.startswith("[out#0/flv @ ") and line.rstrip().endswith("All streams finished"):
                self.finished_muxing = time.monotonic()
            diagnostic = FFMPEG_DIAGNOSTIC.match(line.strip())
            if receiver or not diagnostic:
                continue
            level, message = diagnostic.groups()
            if level != "warning" and any(text in message.lower() for text in ("unauthorized", "authentication failed", "forbidden",
                    "invalid data", "permission denied", "unsupported codec", "invalid stream key")):
                self.permanent = True
            message = STREAM_URL.sub("[地址已隐藏]", message)
            for secret in self.redactions:
                message = message.replace(secret, "[已隐藏]")
            message = "".join(character for character in message if character.isprintable())
            self.diagnostics.append(f"[{level}] {message[:240]}")

    def spawn(self, args, receiver=False, observe_finish=False):
        level = "level+verbose" if observe_finish else "level+warning"
        proc = subprocess.Popen([FF, "-nostdin", "-hide_banner", "-loglevel", level,
                                 "-nostats", "-progress", "pipe:1", *args],
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, encoding="utf8", errors="replace",
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        for fn, params in [(self.read, (proc, receiver)), (self.errors, (proc, receiver, observe_finish))]:
            reader = threading.Thread(target=fn, args=params, daemon=True)
            reader.start()
            if not receiver:
                self.send_readers.append(reader)
        return proc

    def start(self, row):
        media = ROOT / row["digest"]
        if not media.is_file():
            raise FileNotFoundError()
        url = row["destination"]
        if url is None:
            # One disposable, local-only RTMP listener for each rehearsal output.
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                url = "rtmp://127.0.0.1:%d/check/%s" % (sock.getsockname()[1], secrets.token_hex(8))
            self.rx = self.spawn(["-listen", "1", "-timeout", "12", "-analyzeduration", "400000",
                                  "-probesize", "65536", "-i", url, "-map", "0:v:0",
                                  "-c", "copy", "-f", "null", "-"], True)
            time.sleep(0.45)
            if self.rx.poll() is not None:
                raise OSError()
        url_parts = urlsplit(url)
        parts = url_parts.path.lstrip("/").split("/")
        credentials = {"/".join(parts[index:]) for index in range(len(parts))}
        credentials.update((url_parts.query, url_parts.fragment))
        credentials.update(value for _, value in parse_qsl(url_parts.query, keep_blank_values=False))
        self.redactions = tuple(sorted({form for value in credentials for form in (value, unquote(value)) if form},
                                       key=len, reverse=True))
        stream_inputs, audio_map = self.stream_inputs(media, row["loop"])
        self.tx = self.spawn([*stream_inputs, "-map", "0:v:0", "-map", audio_map, "-c", "copy", "-f", "flv",
                              "-flvflags", "no_duration_filesize", url], observe_finish=not row["loop"])

    def stream_inputs(self, media, looping):
        clock = ["-stream_loop", "-1"] if looping else []
        base = [*clock, "-re", "-protocol_whitelist", "file"]
        window = video_window(media)
        if window is None:
            return [*base, "-f", "mov", "-i", str(media)], "0:a:0?"
        video_end, duration = window
        # Keep video packets on their native input. The separate audio playlist sets each loop's
        # timestamp explicitly, so fractional AAC packets do not accumulate an A/V delay.
        segment = f"file {media.name}\noutpoint {video_end:.6f}\nduration {duration:.6f}\n"
        with tempfile.NamedTemporaryFile(mode="w", encoding="ascii", dir=ROOT, prefix=".streamgo-audio-",
                                         suffix=".ffconcat", delete=False) as playlist:
            self.audio_playlist = Path(playlist.name)
            playlist.write("ffconcat version 1.0\n")
            playlist.write(segment * (AUDIO_LOOP_SEGMENTS if looping else 1))
        return [*base, "-f", "mov", "-discard:a", "all", "-i", str(media),
                *base, "-f", "concat", "-safe", "1", "-auto_convert", "0", "-discard:v", "all", "-i",
                str(self.audio_playlist)], "1:a:0"

    def close(self):
        terminate(self.tx)
        terminate(self.rx)
        for reader in self.send_readers:
            reader.join(timeout=0.25)
        if self.audio_playlist is not None:
            self.audio_playlist.unlink(missing_ok=True)


def transition(c, row, state, reason="", delay=0):
    attempts = row["attempts"] + int(bool(delay))
    c.execute("""UPDATE outputs SET state=?,wanted=?,reason=?,attempts=?,due=?,kbps=NULL,received=0
                 WHERE id=?""", (state, int(bool(delay)), reason, attempts,
                                  time.time()+delay if delay else 0, row["id"]))
    level = {"error":"error", "retry":"warning", "hold":"warning"}.get(state, "info")
    message = reason or {"stopped":"已停止", "done":"已播完"}.get(state, state)
    audit(c, "输出 #%d · %s" % (row["id"], message), level, row["job"], row["run"])


def failure(c, row, reason, permanent=False):
    if not row["wanted"]:
        transition(c, row, "stopped")
    elif row["recover"] and not permanent and row["attempts"] < len(DELAYS):
        transition(c, row, "retry", reason + "，等待重试", DELAYS[row["attempts"]] + random.random())
    else:
        transition(c, row, "error", reason)


def reconcile():
    # Docker owns the process namespace. A new container starts without old children.
    with db(True) as c:
        if "media" not in {row[1] for row in c.execute("PRAGMA table_info(outputs)")}:
            c.execute("ALTER TABLE outputs ADD COLUMN media INTEGER REFERENCES media(id)")
        c.execute("CREATE TABLE IF NOT EXISTS worker_protocol (id INTEGER PRIMARY KEY, owner TEXT NOT NULL)")
        for row in c.execute(query + " WHERE o.wanted OR o.state='stopping'").fetchall():
            if not row["wanted"]:
                transition(c, row, "stopped")
            elif not row["recover"]:
                transition(c, row, "hold", "服务重启，等待手动启动")
            elif row["state"] != "retry":
                failure(c, row, "执行服务重启")
        audit(c, "执行服务已启动并核对任务")
        c.execute("INSERT OR REPLACE INTO heartbeat VALUES(1,?,?)", (time.time(), owner))
        c.execute("INSERT OR REPLACE INTO worker_protocol VALUES(1,?)", (owner,))


def launch(row):
    ident = row["id"]
    token = secrets.token_hex(6)
    with db(True) as c:
        ok = c.execute("""UPDATE outputs SET state='starting',run=?,reason='',due=0,progress=0,
                      seen=0,received=0,kbps=NULL WHERE id=? AND state IN ('queued','retry') AND wanted=1""",
                       (token, ident)).rowcount
        if not ok:
            return
        audit(c, "输出 #%d · 正在连接" % ident, job=row["job"], run=token)
    run = Run()
    active[ident] = run
    try:
        run.start(row)
    except OSError as exc:
        run.close()
        active.pop(ident)
        with db(True) as c:
            current = c.execute(query + " WHERE o.id=?", (ident,)).fetchone()
            failure(c, current, "素材或执行文件缺失" if isinstance(exc, FileNotFoundError) else "无法启动输出",
                    isinstance(exc, FileNotFoundError))
        return
    with db() as c:
        wanted = c.execute("SELECT wanted FROM outputs WHERE id=?", (ident,)).fetchone()[0]
    if not wanted:
        run.close()


def poll(row):
    ident = row["id"]
    run = active.get(ident)
    if not run:
        if row["state"] == "stopping":
            with db(True) as c:
                transition(c, row, "stopped")
        elif row["wanted"] and row["due"] <= time.time():
            launch(row)
        return
    exitcode = run.tx.poll()
    duration, _, stamp, rate = run.sample
    finished = run.finished_muxing
    timeout = SEND_TIMEOUT if stamp else CONNECT_TIMEOUT
    if finished is not None:
        timeout = FINISH_TIMEOUT
    stalled_for = time.monotonic() - max(run.last, finished or 0)
    if row["wanted"] and exitcode is None and stalled_for < timeout:
        reason = FINISHING if finished is not None else ""
        if stamp and (stamp != row["seen"] or reason != row["reason"]):
            with db(True) as c:
                changed = c.execute("""UPDATE outputs SET state='running',progress=?,kbps=?,seen=?,received=?,reason=?,
                                    attempts=CASE WHEN ?>=60 THEN 0 ELSE attempts END
                                    WHERE id=? AND run=? AND wanted=1""",
                                    (duration, rate, stamp, run.received, reason, duration, ident, row["run"])).rowcount
                if changed and row["state"] != "running":
                    audit(c, "输出 #%d · 已发送数据" % ident, "success", row["job"], row["run"])
        return
    watchdog = row["wanted"] and exitcode is None
    if watchdog:
        # Progress can arrive while the supervisor is reading the previous sample.
        if run.sample[2] != stamp or run.finished_muxing != finished or time.monotonic() - run.last < timeout:
            return
    before_termination = run.diagnostics.copy() if watchdog else None
    run.close()
    duration, size, stamp, _ = run.sample
    finished = finished if watchdog else run.finished_muxing
    active.pop(ident)
    with db(True) as c:
        current = c.execute(query + " WHERE o.id=?", (ident,)).fetchone()
        if stamp > current["seen"]:
            c.execute("UPDATE outputs SET progress=?,seen=? WHERE id=?", (duration, stamp, ident))
        if not current["wanted"]:
            transition(c, current, "stopped")
        elif exitcode == 0 and not current["loop"]:
            transition(c, current, "done")
        else:
            if run.permanent:
                reason = "请检查平台授权和文件格式"
            elif finished is not None:
                reason = "片尾关闭连接超时" if watchdog else "片尾关闭连接失败"
            else:
                reason = ("发送超时" if stamp else "连接超时") if watchdog else "推流中断，请核对网络和目标"
            trigger = f"{stalled_for:.1f} 秒无进度，StreamGo 已终止进程" if watchdog else f"进程退出码 {exitcode}"
            details = [trigger + f" · 上次进度 {duration:.2f} 秒" + (f" · 已发送 {size} 字节" if size else "")]
            diagnostics = before_termination if watchdog else run.diagnostics.copy()
            details.extend(diagnostics or ["FFmpeg 在此之前未报告警告或错误。"])
            audit(c, f"输出 #{ident} · FFmpeg 发送诊断\n" + "\n".join(details),
                  "warning", current["job"], current["run"])
            failure(c, current, reason, run.permanent)


def main():
    guard = lock()
    signal.signal(signal.SIGTERM, lambda *_: closing.set())
    signal.signal(signal.SIGINT, lambda *_: closing.set())
    reconcile()
    last = 0
    try:
        while not closing.wait(0.4):
            if time.monotonic() - last >= 3:
                with db(True) as c:
                    c.execute("UPDATE heartbeat SET beat=? WHERE owner=?", (time.time(), owner))
                last = time.monotonic()
            with db() as c:
                rows = c.execute(query + " WHERE o.wanted OR o.state='stopping'").fetchall()
            for row in rows:
                if not closing.is_set():
                    poll(row)
    finally:
        for run in active.values():
            run.close()
        with db(True) as c:
            c.execute("UPDATE heartbeat SET beat=0 WHERE owner=?", (owner,))
        guard.close()


if __name__ == "__main__":
    main()
