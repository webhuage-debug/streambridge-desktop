"""Private desktop API. No legacy HTML or browser cookies in managed mode."""
import hashlib
import hmac
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import threading
import time
from urllib.parse import urlsplit

import psutil
import pyotp
from flask import Flask, jsonify, request

from store import FF, ROOT, VERSION, audit, control, db, healthy, password_hash, snapshot

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 16 * 1024**3
sessions = {}
pending = {}
failures = []
auth_lock = threading.Lock()
upload_lock = threading.Lock()


def bad(message, code=400):
    return jsonify(ok=False, message=message), code


def field(key, limit=100):
    value = request.form.get(key, "").strip()
    if not value or len(value) > limit or any(ord(ch) < 32 for ch in value):
        raise ValueError("请检查必填字段及长度。")
    return value


@app.errorhandler(ValueError)
def invalid(_error):
    return bad("请检查输入内容。")


@app.errorhandler(sqlite3.IntegrityError)
def conflict(_error):
    return bad("名称或目标重复，或目标已被其他任务占用。", 409)


@app.before_request
def authorize():
    if request.path == "/health/live":
        return
    if request.headers.get("X-StreamBridge") != "3":
        return bad("客户端版本不兼容。", 403)
    if request.path != "/v1/login" and sessions.get(request.headers.get("Authorization"), 0) < time.time():
        return bad("请重新登录。", 401)


@app.after_request
def no_cache(response):
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/health/live")
def health():
    with db() as c:
        return jsonify(service="streambridge", version=VERSION, online=healthy(c))


def verify(account, password, code):
    saved = account["password"]
    return (hmac.compare_digest(password_hash(password, saved.split(".")[0]), saved)
            and (not account["totp"] or pyotp.TOTP(account["totp"]).verify(code, valid_window=1)))


@app.post("/v1/login")
def login():
    with auth_lock:
        now = time.time()
        failures[:] = [stamp for stamp in failures if now-stamp < 300]
        if len(failures) >= 6:
            return bad("登录尝试过多，请 5 分钟后重试。", 429)
        with db() as c:
            user = c.execute("SELECT * FROM account").fetchone()
        if request.form.get("username") != "sbadmin" or not verify(
                user, request.form.get("password", "")[:4096], request.form.get("code", "")):
            failures.append(now)
            with db(True) as c:
                audit(c, "登录未通过", "warning")
            return bad("请检查后台账号、密码和二步验证码。", 403)
        failures.clear()
        token = secrets.token_urlsafe(32)
        for old in list(sessions):
            if sessions[old] < now:
                sessions.pop(old)
        sessions[token] = now + 12 * 3600
        with db(True) as c:
            audit(c, "管理员登录", "success")
        return jsonify(ok=True, token=token, instance=user["instance"])


@app.post("/v1/account")
def account():
    token = request.headers["Authorization"]
    with auth_lock:
        with db() as c:
            user = c.execute("SELECT * FROM account").fetchone()
        if token not in sessions or not verify(user, request.form.get("password", ""), request.form.get("code", "")):
            return bad("当前密码或二步验证码有误。")
        action = field("action")
        if action == "bind":
            seed = pyotp.random_base32()
            pending[token] = (seed, time.time()+300)
            return jsonify(ok=True, seed=seed)
        if action == "confirm":
            seed, expiry = pending.pop(token, (None, 0))
            if not seed or expiry < time.time() or not pyotp.TOTP(seed).verify(request.form.get("newcode",""), valid_window=1):
                return bad("绑定已过期或验证码不正确，请重新生成。")
        elif action == "password":
            new = request.form.get("new", "")
            if not 12 <= len(new) <= 256:
                return bad("新密码应为 12 至 256 个字符。")
            hashed = password_hash(new)
        elif action != "disable":
            return bad("操作无效。")
        with db(True) as c:
            if action == "password":
                c.execute("UPDATE account SET password=?", (hashed,))
            else:
                c.execute("UPDATE account SET totp=?", (seed if action == "confirm" else None,))
            audit(c, "账号安全设置已更改，撤销会话", "warning")
        sessions.clear()
        pending.clear()
    return jsonify(ok=True)


def history(c):
    clauses, values = [], []
    for key, op in [("job","="), ("level","="), ("stamp",">="), ("id","<")]:
        item = request.args.get(key)
        if item:
            clauses.append(key + op + "?")
            values.append(item)
    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    events = c.execute("SELECT * FROM events" + where + " ORDER BY id DESC LIMIT 51", values).fetchall()
    return [dict(id=r["id"], time=time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(r["stamp"]))+" UTC",
                 level=r["level"], action=r["action"], job=r["job"], run=r["run"]) for r in events]


@app.get("/v1/snapshot")
def status():
    with db() as c:
        workspace = snapshot(c)
        user = c.execute("SELECT instance,totp IS NOT NULL FROM account").fetchone()
        events = history(c)
    resources = dict(cpu=psutil.cpu_percent(), memory=psutil.virtual_memory().percent,
                     disk=psutil.disk_usage(str(ROOT)).percent, swap=psutil.swap_memory().percent)
    return jsonify(ok=True, workspace=workspace, resources=resources, instance=user[0],
                   twoFactor=bool(user[1]), events=events[:50], more=len(events)>50)


@app.post("/v1/target")
def target():
    url = field("url", 2048)
    parts = urlsplit(url)
    key = field("key", 4096)
    if (parts.scheme not in ("rtmp", "rtmps") or not parts.hostname or parts.username is not None
            or parts.query or parts.fragment or parts.port == 0 or any(ch.isspace() for ch in url+key)):
        return bad("请检查 RTMP 或 RTMPS 地址和流密钥。")
    destination = url.rstrip("/") + "/" + key.lstrip("/")
    with db(True) as c:
        ident = request.form.get("id")
        if ident:
            if c.execute("SELECT 1 FROM outputs WHERE target=? AND (wanted OR state='stopping')", (ident,)).fetchone():
                return bad("请先停止使用此目标的任务。", 409)
            if not c.execute("UPDATE targets SET name=?,destination=? WHERE id=? AND destination IS NOT NULL",
                             (field("name"), destination, ident)).rowcount:
                return bad("目标不存在。")
            c.execute("UPDATE jobs SET revision=revision+1 WHERE id IN (SELECT job FROM outputs WHERE target=?)", (ident,))
            audit(c, "已更新推流目标", "success")
        else:
            c.execute("INSERT INTO targets(name,destination) VALUES(?,?)", (field("name"), destination))
            audit(c, "已添加推流目标", "success")
    return jsonify(ok=True)


def create_job(c, name, asset, targets, loop, recover):
    ids = list(dict.fromkeys(targets))
    if not 1 <= len(ids) <= 4 or not c.execute("SELECT 1 FROM media WHERE id=?", (asset,)).fetchone():
        raise ValueError()
    job = c.execute("INSERT INTO jobs(name,media,loop,recover) VALUES(?,?,?,?)",
                    (name, asset, loop, loop and recover)).lastrowid
    for ident in ids:
        c.execute("INSERT INTO outputs(job,target) VALUES(?,?)", (job, ident))
    audit(c, "已创建任务", "success", job)
    return job


@app.post("/v1/job")
def new_job():
    with db(True) as c:
        create_job(c, field("name"), field("asset"), request.form.getlist("target"),
                   request.form.get("loop") == "on", request.form.get("recover") == "on")
    return jsonify(ok=True)


@app.post("/v1/control")
def operate():
    with db(True) as c:
        try:
            control(c, int(field("id")), field("revision"), field("command"))
        except ValueError as exc:
            return bad(str(exc) if str(exc).startswith(("任务","执行","无效")) else "任务参数错误。", 409)
    return jsonify(ok=True)


def register(c, file, digest, name):
    size = file.stat().st_size
    os.replace(file, ROOT / digest)
    c.execute("INSERT OR IGNORE INTO media(name,digest,size) VALUES(?,?,?)", (name, digest, size))
    return c.execute("SELECT id FROM media WHERE digest=?", (digest,)).fetchone()[0]


@app.post("/v1/rehearse")
def rehearse():
    if not upload_lock.acquire(False):
        return bad("请等待素材处理完成。")
    sample = ROOT / "sample.part"
    try:
        with db() as c:
            if not healthy(c):
                return bad("执行服务未就绪。")
            existing = c.execute("""SELECT j.id FROM jobs j JOIN outputs o ON j.id=o.job
                                    JOIN targets t ON o.target=t.id WHERE t.destination IS NULL
                                    AND j.name='双路试播' LIMIT 1""").fetchone()
            if existing:
                return jsonify(ok=True)
        subprocess.run([FF,"-nostdin","-loglevel","error","-y","-f","lavfi","-i","testsrc2=size=480x270:rate=25",
                        "-an","-t","5","-c:v","libx264","-preset","ultrafast","-g","25","-bf","0","-f","mp4",str(sample)],
                       check=True, timeout=30, stderr=subprocess.DEVNULL)
        with db(True) as c:
            ident = register(c, sample, hashlib.sha256(sample.read_bytes()).hexdigest(), "试播测试图.mp4")
            targets = [c.execute("INSERT INTO targets(name) VALUES(?)", ("隔离接收端 "+k,)).lastrowid for k in "AB"]
            create_job(c, "双路试播", ident, targets, True, False)
    finally:
        sample.unlink(missing_ok=True)
        upload_lock.release()
    return jsonify(ok=True)


@app.post("/v1/media")
def media():
    size = request.content_length
    if not size or size > shutil.disk_usage(ROOT).free-512*1024**2:
        return bad("文件为空或可用空间不足，服务器需预留 512 MiB。")
    if not upload_lock.acquire(False):
        return bad("正在处理另一份素材。")
    file = ROOT / "incoming.part"
    try:
        checksum = hashlib.sha256()
        with file.open("wb") as output:
            while chunk := request.stream.read(1024*1024):
                output.write(chunk)
                checksum.update(chunk)
        digest = checksum.hexdigest()
        if file.stat().st_size != size or digest != request.headers.get("X-SHA256"):
            return bad("文件大小或 SHA-256 不一致，请重新上传。")
        # Only self-contained MP4, H.264 and optional AAC can use stream copy.
        probe = subprocess.run([FF,"-nostdin","-hide_banner","-protocol_whitelist","file",
                                "-f","mov","-i",str(file),"-map","0:v:0","-frames:v","1","-f","null","-"],
                               stderr=subprocess.PIPE, timeout=20)
        info = probe.stderr.decode(errors="replace").split("Stream mapping:")[0]
        if probe.returncode or not re.search(r"Video: h264\b", info) or re.search(r"Audio: (?!aac\b)", info):
            return bad("需要可解码的 H.264 MP4 视频，音轨请选择 AAC 或无声。")
        from urllib.parse import unquote
        name = unquote(request.headers.get("X-Filename","video.mp4"))[:160]
        with db(True) as c:
            ident = register(c, file, digest, name)
            audit(c, "素材已校验并入库", "success")
        return jsonify(ok=True, id=str(ident), name=name, digest=digest)
    except (OSError, subprocess.TimeoutExpired):
        return bad("无法保存或解析视频，请检查空间和视频格式。")
    finally:
        file.unlink(missing_ok=True)
        upload_lock.release()
