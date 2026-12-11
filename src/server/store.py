"""Local persistent state shared by the controller and the one process supervisor."""
import hashlib
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(os.environ.get("SB_DATA", "/data"))
FF = os.environ.get("FFMPEG_PATH", "ffmpeg")
VERSION = "0.3.0"
SCHEMA = """
CREATE TABLE IF NOT EXISTS account (
 id INTEGER PRIMARY KEY CHECK(id=1), password TEXT NOT NULL, totp TEXT, instance TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS media (
 id INTEGER PRIMARY KEY, name TEXT, digest TEXT UNIQUE, size INTEGER);
CREATE TABLE IF NOT EXISTS targets (
 id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, destination TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS jobs (
 id INTEGER PRIMARY KEY, name TEXT, media INTEGER REFERENCES media(id), loop INTEGER,
 recover INTEGER, revision INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS outputs (
 id INTEGER PRIMARY KEY, job INTEGER REFERENCES jobs(id), target INTEGER REFERENCES targets(id),
 wanted INTEGER DEFAULT 0, state TEXT DEFAULT 'stopped', run TEXT, attempts INTEGER DEFAULT 0,
 due REAL DEFAULT 0, progress REAL DEFAULT 0, kbps INTEGER, seen REAL DEFAULT 0, received REAL DEFAULT 0,
 reason TEXT DEFAULT '', UNIQUE(job,target));
CREATE UNIQUE INDEX IF NOT EXISTS reserved ON outputs(target) WHERE wanted=1 OR state='stopping';
CREATE TABLE IF NOT EXISTS heartbeat (id INTEGER PRIMARY KEY, beat REAL, owner TEXT);
CREATE TABLE IF NOT EXISTS events (
 id INTEGER PRIMARY KEY, stamp INTEGER, level TEXT, action TEXT, job INTEGER, run TEXT);
"""


@contextmanager
def db(write=False):
    con = sqlite3.connect(ROOT / "state.db", timeout=5)
    con.row_factory = sqlite3.Row
    try:
        con.execute("PRAGMA foreign_keys=ON")
        con.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        yield con
        con.commit()
    finally:
        con.close()


def password_hash(value, salt=None):
    salt = salt or secrets.token_hex(16)
    key = hashlib.pbkdf2_hmac("sha256", value.encode(), salt.encode(), 600000)
    return salt + "." + key.hex()


def initialize(password):
    ROOT.mkdir(exist_ok=True)
    with db(True) as c:
        c.executescript(SCHEMA)
        c.execute("INSERT OR IGNORE INTO account VALUES(1,?,NULL,?)",
                  (password_hash(password), secrets.token_hex(12)))


def audit(c, action, level="info", job=None, run=None):
    c.execute("INSERT INTO events(stamp,level,action,job,run) VALUES(?,?,?,?,?)",
              (int(time.time()), level, action, job, run))
    c.execute("DELETE FROM events WHERE id <= (SELECT max(id)-5000 FROM events)")


def healthy(c):
    beat = c.execute("SELECT beat FROM heartbeat WHERE id=1").fetchone()
    return bool(beat and -2 <= time.time() - beat[0] < 15)


def control(c, job, revision, command):
    current = c.execute("SELECT revision FROM jobs WHERE id=?", (job,)).fetchone()
    if not current or str(current[0]) != revision:
        raise ValueError("任务已变化，请刷新后重试。")
    if command == "start":
        if not healthy(c):
            raise ValueError("执行服务离线，暂时无法开播。")
        if c.execute("SELECT 1 FROM outputs WHERE job=? AND (wanted OR state='stopping')", (job,)).fetchone():
            raise ValueError("任务已启动或正在停止。")
        c.execute("""UPDATE outputs SET wanted=1,state='queued',attempts=0,due=0,run=NULL,
                  reason='',progress=0,kbps=NULL,seen=0,received=0 WHERE job=?""", (job,))
        audit(c, "已受理启动", job=job)
    elif command == "stop":
        c.execute("""UPDATE outputs SET wanted=0,due=0,state=CASE
                  WHEN state IN ('starting','running','stopping') THEN 'stopping'
                  ELSE 'stopped' END WHERE job=?""", (job,))
        audit(c, "已受理手动停止，取消恢复", job=job)
    else:
        raise ValueError("无效操作。")
    c.execute("UPDATE jobs SET revision=revision+1 WHERE id=?", (job,))


def snapshot(c):
    online = healthy(c)
    tasks = []
    for job in c.execute("SELECT * FROM jobs ORDER BY id DESC"):
        outputs = []
        for r in c.execute("""SELECT o.*, t.name, t.destination IS NULL AS internal FROM outputs o
                              JOIN targets t ON o.target=t.id WHERE job=? ORDER BY o.id""", (job["id"],)):
            state = r["state"]
            if not online and (r["wanted"] or state == "stopping"):
                state = "offline"
            elif state == "running" and time.time() - r["seen"] > 10:
                state = "stalled"
            outputs.append(dict(name=r["name"], state=state, run=r["run"], attempts=r["attempts"],
                                due=r["due"], seconds=int(r["progress"]), kbps=r["kbps"],
                                reason=r["reason"], internal=bool(r["internal"]), seen=r["seen"],
                                received=r["received"] if state == "running" and time.time()-r["received"] < 8 else 0))
        active = c.execute("SELECT 1 FROM outputs WHERE job=? AND wanted=1", (job["id"],)).fetchone()
        tasks.append(dict(id=str(job["id"]), name=job["name"], target="、".join(o["name"] for o in outputs),
                          loop=bool(job["loop"]), recover=bool(job["recover"]), outputs=outputs,
                          active=bool(active), revision=str(job["revision"])))
    return dict(admin=True, managed=True, online=online, tasks=tasks,
                targets=[dict(id=str(t[0]), name=t[1], internal=t[2] is None)
                         for t in c.execute("SELECT id,name,destination FROM targets ORDER BY id")],
                assets=[dict(id=str(m[0]), name=m[1], size=m[2], digest=m[3])
                        for m in c.execute("SELECT id,name,size,digest FROM media ORDER BY id DESC")])
