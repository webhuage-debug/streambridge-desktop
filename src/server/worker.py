"""One supervisor per installation. Only operates on its own subprocess handles."""
import os
import random
import secrets
import signal
import socket
import subprocess
import threading
import time

from store import FF, ROOT, audit, db

DELAYS = (5, 15, 45)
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


class Run:
    def __init__(self):
        self.tx = self.rx = None
        self.sample = (0, 0, 0, None)
        self.received = 0
        self.permanent = False
        self.last = time.monotonic()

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
                    if duration > prev and size > count:
                        now = time.time()
                        rate = round((size-count)*8 / max(0.01, now-stamp)/1000) if stamp else None
                        self.sample = (duration, size, now, rate)
                        self.last = time.monotonic()

    def errors(self, proc):
        for line in proc.stderr:
            if any(msg in line.lower() for msg in ("unauthorized", "authentication failed", "forbidden",
                    "invalid data", "permission denied", "unsupported codec", "invalid stream key")):
                self.permanent = True

    def spawn(self, args, receiver=False):
        proc = subprocess.Popen([FF, "-nostdin", "-hide_banner", "-loglevel", "error",
                                 "-nostats", "-progress", "pipe:1", *args],
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, encoding="utf8", errors="replace",
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        for fn, params in [(self.read, (proc, receiver)), (self.errors, (proc,))]:
            threading.Thread(target=fn, args=params, daemon=True).start()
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
        loop = ["-stream_loop", "-1"] if row["loop"] else []
        self.tx = self.spawn([*loop, "-re", "-protocol_whitelist", "file", "-f", "mov", "-i", str(media),
                              "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-f", "flv",
                              "-flvflags", "no_duration_filesize", url])

    def close(self):
        terminate(self.tx)
        terminate(self.rx)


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
    if row["wanted"] and exitcode is None and time.monotonic() - run.last < 20:
        if stamp and stamp != row["seen"]:
            with db(True) as c:
                changed = c.execute("""UPDATE outputs SET state='running',progress=?,kbps=?,seen=?,received=?,
                                    attempts=CASE WHEN ?>=60 THEN 0 ELSE attempts END
                                    WHERE id=? AND run=? AND wanted=1""",
                                    (duration, rate, stamp, run.received, duration, ident, row["run"])).rowcount
                if changed and row["state"] != "running":
                    audit(c, "输出 #%d · 已发送数据" % ident, "success", row["job"], row["run"])
        return
    run.close()
    active.pop(ident)
    with db(True) as c:
        current = c.execute(query + " WHERE o.id=?", (ident,)).fetchone()
        if not current["wanted"]:
            transition(c, current, "stopped")
        elif exitcode == 0 and not current["loop"]:
            transition(c, current, "done")
        elif run.permanent:
            failure(c, current, "请检查平台授权和文件格式", True)
        else:
            failure(c, current, "发送超时" if exitcode is None else "推流中断，请核对网络和目标")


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
