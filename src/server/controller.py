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
from urllib.parse import unquote, urlsplit

import psutil
import pyotp
from flask import Flask, jsonify, request
from werkzeug.exceptions import ClientDisconnected, RequestEntityTooLarge

from store import FF, ROOT, VERSION, audit, control, db, healthy, password_hash, snapshot

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 16 * 1024**3
sessions = {}
pending = {}
failures = []
auth_lock = threading.Lock()
upload_lock = threading.Lock()
schema_lock = threading.Lock()
schema_ready = False
imports = {}
MEDIA_LIMIT = 16 * 1024**3
DISK_RESERVE = 512 * 1024**2
MEDIA_FORMATS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpegts,mpeg,mpegvideo,asf,ogg"
BUSY_OUTPUT = "wanted=1 OR state IN ('starting','running','stopping')"


def bad(message, code=400):
    return jsonify(ok=False, message=message), code


def ensure_controller_schema():
    global schema_ready
    with schema_lock:
        if not schema_ready:
            with db(True) as c:
                c.execute("""CREATE TABLE IF NOT EXISTS media_originals (
                    digest TEXT PRIMARY KEY, size INTEGER NOT NULL, name TEXT NOT NULL,
                    media INTEGER REFERENCES media(id))""")
                c.execute("CREATE TABLE IF NOT EXISTS deleted_jobs (job INTEGER PRIMARY KEY REFERENCES jobs(id))")
            schema_ready = True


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
        return jsonify(service="streambridge", version=VERSION, online=healthy(c), mediaImport=True, losslessMedia=True)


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
    ensure_controller_schema()
    with db() as c:
        workspace = snapshot(c)
        deleted = {str(row[0]) for row in c.execute("SELECT job FROM deleted_jobs")}
        busy = {str(row[0]) for row in c.execute(f"SELECT DISTINCT job FROM outputs WHERE {BUSY_OUTPUT}")}
        workspace["tasks"] = [dict(task, canDelete=task["id"] not in busy)
                              for task in workspace["tasks"] if task["id"] not in deleted]
        workspace["originals"] = [dict(digest=row["digest"], size=row["size"], name=row["name"],
                                       assetId=str(row["media"]) if row["media"] is not None else None)
                                  for row in c.execute("SELECT digest,size,name,media FROM media_originals ORDER BY rowid DESC")]
        user = c.execute("SELECT instance,totp IS NOT NULL FROM account").fetchone()
        events = history(c)
    resources = dict(cpu=psutil.cpu_percent(), memory=psutil.virtual_memory().percent,
                     disk=psutil.disk_usage(str(ROOT)).percent, swap=psutil.swap_memory().percent)
    return jsonify(ok=True, workspace=workspace, resources=resources, instance=user[0],
                   twoFactor=bool(user[1]), events=events[:50], more=len(events)>50, mediaImport=True, losslessMedia=True)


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
    ensure_controller_schema()
    with db(True) as c:
        try:
            job = int(field("id"))
            revision, command = field("revision"), field("command")
            if c.execute("SELECT 1 FROM deleted_jobs WHERE job=?", (job,)).fetchone():
                raise ValueError("任务已删除，请刷新列表。")
            if command == "delete":
                current = c.execute("SELECT revision FROM jobs WHERE id=?", (job,)).fetchone()
                if not current or str(current[0]) != revision:
                    raise ValueError("任务已变化，请刷新后重试。")
                if c.execute(f"SELECT 1 FROM outputs WHERE job=? AND ({BUSY_OUTPUT})", (job,)).fetchone():
                    raise ValueError("任务仍在运行或停止中，请先停止推流并等待结束。")
                c.execute("INSERT INTO deleted_jobs(job) VALUES(?)", (job,))
                audit(c, "已从列表删除任务", "warning", job)
            else:
                control(c, job, revision, command)
        except ValueError as exc:
            return bad(str(exc) if str(exc).startswith(("任务","执行","无效")) else "任务参数错误。", 409)
    return jsonify(ok=True)


def register(c, file, digest, name):
    size = file.stat().st_size
    if file != ROOT / digest:
        os.replace(file, ROOT / digest)
    c.execute("INSERT OR IGNORE INTO media(name,digest,size) VALUES(?,?,?)", (name, digest, size))
    return c.execute("SELECT id FROM media WHERE digest=?", (digest,)).fetchone()[0]


@app.post("/v1/rehearse")
def rehearse():
    ensure_controller_schema()
    if not upload_lock.acquire(False):
        return bad("请等待素材处理完成。")
    sample = ROOT / "sample.part"
    try:
        with db() as c:
            if not healthy(c):
                return bad("执行服务未就绪。")
            existing = c.execute("""SELECT j.id FROM jobs j JOIN outputs o ON j.id=o.job
                                    JOIN targets t ON o.target=t.id WHERE t.destination IS NULL
                                    AND j.name='双路试播' AND j.id NOT IN (SELECT job FROM deleted_jobs)
                                    LIMIT 1""").fetchone()
            if existing:
                return jsonify(ok=True)
        subprocess.run([FF,"-nostdin","-loglevel","error","-y","-f","lavfi","-i","testsrc2=size=480x270:rate=25",
                        "-an","-t","5","-c:v","libx264","-preset","ultrafast","-g","25","-bf","0","-f","mp4",str(sample)],
                       check=True, timeout=30, stderr=subprocess.DEVNULL)
        with db(True) as c:
            ident = register(c, sample, hashlib.sha256(sample.read_bytes()).hexdigest(), "试播测试图.mp4")
            targets = []
            for suffix in "AB":
                name = "隔离接收端 " + suffix
                c.execute("INSERT OR IGNORE INTO targets(name) VALUES(?)", (name,))
                row = c.execute("SELECT id FROM targets WHERE name=? AND destination IS NULL", (name,)).fetchone()
                if not row:
                    return bad("隔离接收端名称已被占用。", 409)
                targets.append(row[0])
            create_job(c, "双路试播", ident, targets, True, False)
    finally:
        sample.unlink(missing_ok=True)
        upload_lock.release()
    return jsonify(ok=True)


def ffmpeg_input(file, formats):
    return [FF, "-nostdin", "-hide_banner", "-protocol_whitelist", "file",
            "-format_whitelist", formats, "-threads", "1", "-i", str(file)]


def stream_copy_ready(file):
    try:
        probe = subprocess.run([*ffmpeg_input(file, "mov,mp4,m4a,3gp,3g2,mj2"), "-map", "0:V:0",
                                "-frames:v", "1", "-f", "null", "-"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=20)
    except subprocess.TimeoutExpired:
        return False
    info = probe.stderr.decode(errors="replace").split("Stream mapping:")[0]
    video = re.findall(r"Video: ([^\n]+)", info)
    audio = re.findall(r"Audio: ([^\n]+)", info)
    return (probe.returncode == 0 and len(video) == 1 and video[0].startswith("h264")
            and re.search(r"\byuv420p(?:\b|\()", video[0]) is not None
            and len(audio) <= 1 and all(track.startswith("aac") for track in audio))


def media_event(upload_id, message, level="warning"):
    detail = f"素材上传 {upload_id} · {message}"
    try:
        with db(True) as c:
            audit(c, detail, level)
    except sqlite3.Error:
        app.logger.warning("%s", detail)


def media_failure(upload_id, code, message, status=400, detail=None):
    media_event(upload_id, detail or message)
    return jsonify(ok=False, message=message, uploadFailure=code), status


def save_media(file, digest, name, source_digest, upload_id):
    with db(True) as c:
        ident = register(c, file, digest, name)
        c.execute("UPDATE media_originals SET media=? WHERE digest=?", (ident, source_digest))
        audit(c, f"素材已校验并入库 · 上传 {upload_id}", "success")
    return dict(ok=True, id=str(ident), name=name, digest=digest, sourceDigest=source_digest, originalSaved=True)


def media_digest(file):
    checksum = hashlib.sha256()
    with file.open("rb") as stream:
        while chunk := stream.read(1024*1024):
            checksum.update(chunk)
    return checksum.hexdigest()


def save_original(file, digest, size, name, upload_id):
    saved = ROOT / digest
    with db(True) as c:
        os.replace(file, saved)
        c.execute("INSERT OR IGNORE INTO media_originals(digest,size,name) VALUES(?,?,?)", (digest, size, name))
        audit(c, f"原片已核对 SHA-256 并保留 · 上传 {upload_id}", "success")
        existing = c.execute("""SELECT media.id,media.digest FROM media_originals
                                JOIN media ON media.id=media_originals.media
                                WHERE media_originals.digest=?""", (digest,)).fetchone()
    if existing and (ROOT / existing["digest"]).is_file():
        return saved, dict(ok=True, id=str(existing["id"]), name=name, digest=existing["digest"],
                           sourceDigest=digest, originalSaved=True)
    return saved, None


def convert_media(ident, file, converted, name, source_digest, upload_id):
    result = dict(ok=False, uploadFailure="MEDIA_DECODE", message="无法解码这份视频。请检查格式或文件是否损坏。")
    try:
        budget = min(MEDIA_LIMIT, shutil.disk_usage(ROOT).free - DISK_RESERVE)
        if budget <= 0:
            result = dict(ok=False, uploadFailure="MEDIA_SPACE", message="VPS 磁盘空间不足，无法开始转码。")
            return
        task = subprocess.run(["nice", "-n", "10", *ffmpeg_input(file, MEDIA_FORMATS), "-v", "error",
                               "-xerror", "-filter_threads", "1", "-map", "0:V:0", "-map", "0:a:0?",
                               "-vf", "scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
                               "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-threads", "1",
                               "-c:a", "aac", "-ac", "2", "-b:a", "160k", "-map_metadata", "-1",
                               "-map_chapters", "-1", "-fs", str(budget), "-f", "mp4", str(converted)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=7200)
        if converted.exists() and converted.stat().st_size >= budget:
            result = dict(ok=False, uploadFailure="MEDIA_SPACE", message="转码结果超过文件大小或可用磁盘空间上限。")
        elif task.returncode == 0 and stream_copy_ready(converted):
            result = save_media(converted, media_digest(converted), name, source_digest, upload_id)
    except subprocess.TimeoutExpired:
        result = dict(ok=False, uploadFailure="MEDIA_TIMEOUT", message="VPS 转码超过两小时。可先将素材分段后再上传。")
    except (OSError, sqlite3.Error):
        result = dict(ok=False, uploadFailure="MEDIA_SAVE", message="无法保存转码结果，请检查 VPS 可用磁盘和素材库。")
    finally:
        try:
            converted.unlink(missing_ok=True)
        finally:
            try:
                if not result["ok"]:
                    result.update(sourceDigest=source_digest, originalSaved=True)
                    media_event(upload_id, "转码失败 · " + result["message"], "error")
            finally:
                imports[ident] = (time.monotonic(), result)
                upload_lock.release()


@app.get("/v1/media/import/<ident>")
def media_import(ident):
    state = imports.get(ident)
    if state is None:
        return bad("服务器没有这项转码记录。请检查素材库后再决定是否重传。", 404)
    _, result = state
    if result is None:
        return jsonify(ok=True, processing=True)
    if not result["ok"]:
        return jsonify(result), 400
    return jsonify(result)


@app.post("/v1/media")
@app.post("/v1/media/lossless")
def media():
    supplied_id = request.headers.get("X-Upload-ID", "")
    upload_id = supplied_id if re.fullmatch(r"[a-f0-9]{32}", supplied_id) else secrets.token_hex(16)
    size = request.content_length
    if size and size > MEDIA_LIMIT:
        return media_failure(upload_id, "UPLOAD_SIZE", "文件超过 16 GiB。", 413)
    if not size or size > shutil.disk_usage(ROOT).free-DISK_RESERVE:
        return media_failure(upload_id, "MEDIA_SPACE", "文件为空或可用空间不足，服务器需预留 512 MiB。")
    if not upload_lock.acquire(False):
        return media_failure(upload_id, "MEDIA_BUSY", "正在处理另一份素材。", 409)
    file = ROOT / "incoming.part"
    converted = ROOT / "converted.part"
    handed_off = False
    original_saved = False
    received = 0
    try:
        ensure_controller_schema()
        media_event(upload_id, f"开始接收 · 预计 {size} 字节", "info")
        converted.unlink(missing_ok=True)
        with file.open("wb") as output:
            while chunk := request.stream.read(1024*1024):
                output.write(chunk)
                received += len(chunk)
            output.flush()
            os.fsync(output.fileno())
        digest = media_digest(file)
        if received != size or digest != request.headers.get("X-SHA256"):
            return media_failure(upload_id, "UPLOAD_DIGEST", "文件大小或 SHA-256 不一致，请重新上传。",
                                 detail=f"校验失败 · 已接收 {received} / {size} 字节")
        name = unquote(request.headers.get("X-Filename", "video.mp4"))[:160]
        accepts_conversion = request.path == "/v1/media/lossless" or request.headers.get("X-Media-Import") == "1"
        if not accepts_conversion and not stream_copy_ready(file):
            return media_failure(upload_id, "MEDIA_CLIENT", "此桌面版本需要 H.264 视频与 AAC 音轨，请升级后再上传其他格式。")
        original, existing = save_original(file, digest, size, name, upload_id)
        original_saved = True
        if existing:
            return jsonify(existing)
        if not accepts_conversion or stream_copy_ready(original):
            return jsonify(save_media(original, digest, name, digest, upload_id))
        for old, (stamp, _) in list(imports.items()):
            if time.monotonic() - stamp > 12 * 3600:
                imports.pop(old, None)
        while len(imports) >= 128:
            imports.pop(next(iter(imports)))
        ident = secrets.token_hex(16)
        imports[ident] = (time.monotonic(), None)
        media_event(upload_id, f"收到 {received} 字节 · 开始转码", "info")
        try:
            threading.Thread(target=convert_media, args=(ident,original,converted,name,digest,upload_id), daemon=True).start()
        except RuntimeError:
            imports.pop(ident, None)
            message = "无法启动转码，请稍后重试。"
            media_event(upload_id, message, "error")
            return jsonify(ok=False, uploadFailure="MEDIA_START", message=message, sourceDigest=digest, originalSaved=True), 503
        handed_off = True
        return jsonify(ok=True, importId=ident, sourceDigest=digest, originalSaved=True)
    except ClientDisconnected:
        return media_failure(upload_id, "HTTP_ABORTED", "上传连接提前结束。",
                             detail=f"连接提前结束 · 已读取 {received} / {size} 字节")
    except RequestEntityTooLarge:
        return media_failure(upload_id, "UPLOAD_SIZE", "文件超过 16 GiB。", 413)
    except (OSError, sqlite3.Error):
        if original_saved:
            message = "原片已保留，无法创建推流素材。请检查 VPS 可用磁盘和素材库。"
            media_event(upload_id, message, "error")
            return jsonify(ok=False, uploadFailure="MEDIA_SAVE", message=message, sourceDigest=digest, originalSaved=True), 500
        return media_failure(upload_id, "MEDIA_SAVE", "无法保存视频，请检查 VPS 可用磁盘。")
    finally:
        if not handed_off:
            try:
                file.unlink(missing_ok=True)
            finally:
                upload_lock.release()
