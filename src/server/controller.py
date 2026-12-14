"""Private desktop API. No legacy HTML or browser cookies in managed mode."""
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import time
from fractions import Fraction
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
VISIBLE_MEDIA = "id NOT IN (SELECT media FROM removed_media UNION ALL SELECT media FROM playlist_media)"
LIVE_PROFILES = {
    "standard": (1280, 720, 30, 2, 3000, "720p 横屏"),
    "x": (1280, 720, 30, 3, 9000, "X 横屏"),
    "tiktok": (720, 1280, 25, 2, 2500, "TikTok 竖屏"),
}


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
                c.execute("""CREATE TABLE IF NOT EXISTS media_renditions (
                    original TEXT REFERENCES media_originals(digest) ON DELETE CASCADE,
                    profile TEXT NOT NULL, media INTEGER NOT NULL REFERENCES media(id),
                    PRIMARY KEY(original, profile))""")
                c.execute("CREATE TABLE IF NOT EXISTS deleted_jobs (job INTEGER PRIMARY KEY REFERENCES jobs(id))")
                c.execute("CREATE TABLE IF NOT EXISTS removed_media (media INTEGER PRIMARY KEY REFERENCES media(id))")
                c.execute("CREATE TABLE IF NOT EXISTS media_cleanup (digest TEXT PRIMARY KEY)")
                c.execute("CREATE TABLE IF NOT EXISTS playlist_media (media INTEGER PRIMARY KEY REFERENCES media(id))")
                c.execute("""CREATE TABLE IF NOT EXISTS playlists (job INTEGER PRIMARY KEY REFERENCES jobs(id),
                    state TEXT NOT NULL, message TEXT NOT NULL DEFAULT '')""")
                c.execute("""CREATE TABLE IF NOT EXISTS playlist_items (job INTEGER REFERENCES playlists(job),
                    position INTEGER NOT NULL, media INTEGER NOT NULL REFERENCES media(id), PRIMARY KEY(job,position))""")
                c.execute("UPDATE playlists SET state='failed',message='管理服务重启，请重新创建任务。' WHERE state='preparing'")
            for folder in ROOT.glob("playlist-build-*"):
                if re.fullmatch(r"playlist-build-[0-9a-f]{32}", folder.name) and folder.is_dir() and not folder.is_symlink():
                    shutil.rmtree(folder, ignore_errors=True)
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
    cleanup_media()
    with db() as c:
        workspace = snapshot(c)
        deleted = {str(row[0]) for row in c.execute("SELECT job FROM deleted_jobs")}
        busy = {str(row[0]) for row in c.execute(f"SELECT DISTINCT job FROM outputs WHERE {BUSY_OUTPUT}")}
        playlists = {str(row[0]): dict(state=row[1], message=row[2], names=[])
                     for row in c.execute("SELECT job,state,message FROM playlists")}
        for row in c.execute("""SELECT i.job,m.name FROM playlist_items i JOIN media m ON i.media=m.id
                                ORDER BY i.job,i.position"""):
            playlists[str(row[0])]["names"].append(row[1])
        workspace["tasks"] = [dict(task, playlist=playlists.get(task["id"]), canDelete=task["id"] not in busy
                                  and playlists.get(task["id"], {}).get("state") != "preparing")
                              for task in workspace["tasks"] if task["id"] not in deleted]
        original_digests = {row[0] for row in c.execute("SELECT digest FROM media_originals")}
        references = {}
        for row in c.execute("""SELECT j.media,j.id,j.name FROM jobs j WHERE j.id NOT IN (SELECT job FROM deleted_jobs)
                                UNION SELECT i.media,j.id,j.name FROM playlist_items i JOIN jobs j ON i.job=j.id
                                WHERE j.id NOT IN (SELECT job FROM deleted_jobs)"""):
            references.setdefault(str(row[0]), []).append(dict(id=str(row[1]),name=row[2]))
        visible = {str(row[0]) for row in c.execute(f"SELECT id FROM media WHERE {VISIBLE_MEDIA}")}
        workspace["assets"] = [dict(asset, usedBy=references.get(asset["id"], []),
                                     keepsOriginal=asset["digest"] in original_digests)
                               for asset in workspace["assets"] if asset["id"] in visible]
        asset_digests = {row[0] for row in c.execute("SELECT digest FROM media WHERE id NOT IN (SELECT media FROM removed_media)")}
        workspace["originals"] = [dict(digest=row["digest"], size=row["size"], name=row["name"],
                                       assetId=str(row["media"]) if row["media"] is not None else None,
                                       keepsAsset=row["digest"] in asset_digests)
                                  for row in c.execute("SELECT digest,size,name,media FROM media_originals ORDER BY rowid DESC")]
        workspace["mediaManagement"] = True
        workspace["liveProfiles"] = True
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
    if not 1 <= len(ids) <= 4 or not c.execute(f"SELECT 1 FROM media WHERE id=? AND {VISIBLE_MEDIA}", (asset,)).fetchone():
        raise ValueError()
    job = c.execute("INSERT INTO jobs(name,media,loop,recover) VALUES(?,?,?,?)",
                    (name, asset, loop, loop and recover)).lastrowid
    for ident in ids:
        c.execute("INSERT INTO outputs(job,target) VALUES(?,?)", (job, ident))
    audit(c, "已创建任务", "success", job)
    return job


@app.post("/v1/job")
def new_job():
    ensure_controller_schema()
    name = field("name")
    assets = request.form.getlist("asset")
    targets = request.form.getlist("target")
    loop = request.form.get("loop") == "on"
    recover = request.form.get("recover") == "on"
    profile = request.form.get("liveProfile", "standard")
    if not assets:
        return bad("请选择视频素材。")
    if len(assets) > 1:
        if profile not in LIVE_PROFILES:
            return bad("请选择有效的片单推流规格。")
        return create_playlist(name, assets, targets, loop, recover, profile)
    with db(True) as c:
        create_job(c, name, assets[0], targets, loop, recover)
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
            playlist = c.execute("SELECT state FROM playlists WHERE job=?", (job,)).fetchone()
            if playlist and (playlist[0] == "preparing" or command == "start" and playlist[0] != "ready"):
                raise ValueError("任务的片单还未准备就绪。")
            if command == "delete":
                current = c.execute("SELECT revision FROM jobs WHERE id=?", (job,)).fetchone()
                if not current or str(current[0]) != revision:
                    raise ValueError("任务已变化，请刷新后重试。")
                if c.execute(f"SELECT 1 FROM outputs WHERE job=? AND ({BUSY_OUTPUT})", (job,)).fetchone():
                    raise ValueError("任务仍在运行或停止中，请先停止推流并等待结束。")
                c.execute("INSERT INTO deleted_jobs(job) VALUES(?)", (job,))
                renditions = c.execute("""SELECT m.id,m.digest FROM jobs j JOIN media m ON j.media=m.id
                    JOIN playlist_media p ON p.media=m.id WHERE j.id=?""", (job,)).fetchone()
                if renditions and not media_in_use(c, renditions[0]):
                    retire_media(c, renditions[0], renditions[1])
                audit(c, "已从列表删除任务", "warning", job)
            else:
                control(c, job, revision, command)
        except ValueError as exc:
            return bad(str(exc) if str(exc).startswith(("任务","执行","无效")) else "任务参数错误。", 409)
    if command == "delete":
        cleanup_media()
    return jsonify(ok=True)


def register(c, file, digest, name, playlist=False):
    size = file.stat().st_size
    if file != ROOT / digest:
        os.replace(file, ROOT / digest)
    inserted = c.execute("INSERT OR IGNORE INTO media(name,digest,size) VALUES(?,?,?)", (name, digest, size)).rowcount
    ident = c.execute("SELECT id FROM media WHERE digest=?", (digest,)).fetchone()[0]
    restored = c.execute("DELETE FROM removed_media WHERE media=?", (ident,)).rowcount
    if playlist and (inserted or restored):
        c.execute("INSERT OR IGNORE INTO playlist_media VALUES(?)", (ident,))
    if not playlist:
        c.execute("DELETE FROM playlist_media WHERE media=?", (ident,))
    return ident


def media_in_use(c, ident):
    return c.execute("""SELECT 1 FROM jobs j WHERE j.id NOT IN (SELECT job FROM deleted_jobs)
                        AND (j.media=? OR EXISTS (SELECT 1 FROM playlist_items i WHERE i.job=j.id AND i.media=?))
                        LIMIT 1""", (ident, ident)).fetchone() is not None


def retire_media(c, ident, digest):
    c.execute("INSERT OR IGNORE INTO removed_media VALUES(?)", (ident,))
    c.execute("UPDATE media_originals SET media=NULL WHERE media=?", (ident,))
    c.execute("DELETE FROM media_renditions WHERE media=?", (ident,))
    c.execute("INSERT OR IGNORE INTO media_cleanup VALUES(?)", (digest,))


def cleanup_media():
    if not upload_lock.acquire(False):
        return False
    try:
        with db() as c:
            pending = c.execute("SELECT digest FROM media_cleanup LIMIT 50").fetchall()
        if not pending:
            return True
        completed = []
        with db(True) as c:
            for (digest,) in pending:
                shared = c.execute("""SELECT 1 FROM media_originals WHERE digest=? UNION ALL
                    SELECT 1 FROM media WHERE digest=? AND id NOT IN (SELECT media FROM removed_media) LIMIT 1""",
                                   (digest, digest)).fetchone()
                if not shared:
                    try:
                        (ROOT / digest).unlink(missing_ok=True)
                    except OSError:
                        continue
                completed.append((digest,))
            c.executemany("DELETE FROM media_cleanup WHERE digest=?", completed)
        return len(completed) == len(pending)
    finally:
        upload_lock.release()


@app.post("/v1/media/delete")
def delete_media():
    ensure_controller_schema()
    kind, digest = field("kind"), field("digest")
    if kind not in {"asset", "original"} or not re.fullmatch(r"[0-9a-f]{64}", digest):
        return bad("请检查素材标识。")
    if not upload_lock.acquire(False):
        return bad("VPS 正在上传或处理素材，请稍后再删除。", 409)
    try:
        with db(True) as c:
            if kind == "asset":
                asset = c.execute(f"SELECT id FROM media WHERE digest=? AND {VISIBLE_MEDIA}", (digest,)).fetchone()
                if not asset:
                    return bad("素材已变化，请刷新素材库。", 409)
                if media_in_use(c, asset[0]):
                    return bad("仍有任务引用此素材。请先停止并删除对应任务。", 409)
                retire_media(c, asset[0], digest)
                audit(c, "已删除推流素材", "warning")
            else:
                if not c.execute("DELETE FROM media_originals WHERE digest=?", (digest,)).rowcount:
                    return bad("原片已变化，请刷新素材库。", 409)
                c.execute("INSERT OR IGNORE INTO media_cleanup VALUES(?)", (digest,))
                audit(c, "已删除已校验原片", "warning")
    finally:
        upload_lock.release()
    cleanup_media()
    with db() as c:
        pending = c.execute("SELECT 1 FROM media_cleanup WHERE digest=?", (digest,)).fetchone() is not None
    return jsonify(ok=True, cleanupPending=pending)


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


def create_playlist(name, assets, targets, loop, recover, profile):
    if not upload_lock.acquire(False):
        return bad("VPS 正在上传或处理素材，请稍后再创建片单。", 409)
    handed_off = False
    try:
        with db(True) as c:
            sources = []
            for ident in assets:
                row = c.execute(f"SELECT id,digest FROM media WHERE id=? AND {VISIBLE_MEDIA}", (ident,)).fetchone()
                if not row or not (ROOT / row[1]).is_file():
                    return bad("片单中的素材已变化，请重新选择。", 409)
                sources.append(row)
            job = create_job(c, name, sources[0][0], targets, loop, recover)
            c.execute("INSERT INTO playlists(job,state) VALUES(?,'preparing')", (job,))
            c.executemany("INSERT INTO playlist_items(job,position,media) VALUES(?,?,?)",
                          [(job, position, row[0]) for position, row in enumerate(sources)])
        files = [ROOT / row[1] for row in sources]
        try:
            threading.Thread(target=prepare_playlist, args=(job, files, profile), daemon=True).start()
        except RuntimeError:
            playlist_failed(job, "无法启动片单处理，请重新创建任务。")
        else:
            handed_off = True
        return jsonify(ok=True)
    finally:
        if not handed_off:
            upload_lock.release()


def playlist_failed(job, message):
    with db(True) as c:
        c.execute("UPDATE playlists SET state='failed', message=? WHERE job=?", (message, job))
        audit(c, message, "error", job)


def playlist_encode(arguments, file, deadline):
    budget = min(MEDIA_LIMIT, shutil.disk_usage(ROOT).free - DISK_RESERVE)
    if budget <= 1024 * 1024:
        raise ValueError("VPS 磁盘空间不足，无法生成片单。")
    command = [*arguments, "-fs", str(budget), "-f", "mp4", str(file)]
    if os.name != "nt":
        command = ["nice", "-n", "15", *command]
    subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True,
                   timeout=max(.1, deadline - time.monotonic()))
    if file.stat().st_size >= budget - 256 * 1024:
        raise ValueError("片单超过可用磁盘空间或输出大小上限。")


def normalise_clip(source, output, deadline, profile="standard", formats="mov"):
    inputs = ffmpeg_input(source, formats)
    probe = subprocess.run([*inputs, "-t", "0", "-map", "0:V:0", "-map", "0:a:0?", "-c", "copy", "-f", "null", "-"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=True,
                           timeout=max(.1, min(20, deadline-time.monotonic())))
    has_audio = b"Audio:" in probe.stderr.split(b"Stream mapping:")[0]
    if not has_audio:
        inputs += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
    width, height, fps, interval, kbps, _ = LIVE_PROFILES[profile]
    video = (f"scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
             f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps}")
    rate = f"{kbps}k"
    playlist_encode([*inputs, "-v", "error", "-xerror", "-filter_threads", "1", "-map", "0:V:0",
                     "-map", "0:a:0" if has_audio else "1:a:0", "-vf", video, "-af", "apad", "-shortest",
                     "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-threads", "1",
                     "-b:v", rate, "-minrate", rate, "-maxrate", rate, "-bufsize", f"{2*kbps}k",
                     "-x264-params", "nal-hrd=cbr", "-g", str(fps*interval), "-sc_threshold", "0", "-bf", "0",
                     "-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k", "-video_track_timescale", "90000",
                     "-map_metadata", "-1", "-map_chapters", "-1"], output, deadline)


def prepare_playlist(job, files, profile):
    directory = ROOT / ("playlist-build-" + secrets.token_hex(16))
    try:
        directory.mkdir()
        deadline = time.monotonic() + 7200
        names = []
        for index, source in enumerate(files):
            output = directory / f"clip-{index}.mp4"
            normalise_clip(source, output, deadline, profile)
            names.append("file " + output.name)
        manifest = directory / "order.ffconcat"
        manifest.write_text("ffconcat version 1.0\n" + "\n".join(names) + "\n",encoding="ascii")
        output = directory / "playlist.mp4"
        # Align AAC priming across clips before writing a single RTMP-compatible timeline.
        playlist_encode([FF,"-nostdin","-v","error","-xerror","-protocol_whitelist","file","-f","concat","-safe","1",
                         "-i",str(manifest),"-map","0:v:0","-map","0:a:0","-c:v","copy",
                         "-af","aresample=async=1:first_pts=0","-c:a","aac","-b:a","128k"], output, deadline)
        digest = media_digest(output)
        with db(True) as c:
            rendition = register(c, output, digest, "片单推流文件", playlist=True)
            c.execute("UPDATE jobs SET media=?,revision=revision+1 WHERE id=?", (rendition, job))
            c.execute("UPDATE playlists SET state='ready' WHERE job=?", (job,))
            audit(c, "片单已就绪", "success", job)
    except subprocess.TimeoutExpired:
        playlist_failed(job, "片单处理超时，请缩短素材后重试。")
    except subprocess.CalledProcessError:
        playlist_failed(job, "无法生成片单，请核对每段视频是否可播放。")
    except ValueError as error:
        playlist_failed(job, str(error))
    except (OSError, sqlite3.Error):
        playlist_failed(job, "无法保存片单，请检查 VPS 磁盘和素材库。")
    finally:
        shutil.rmtree(directory, ignore_errors=True)
        upload_lock.release()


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


def live_copy_ready(file):
    if not stream_copy_ready(file):
        return False
    probe = [os.environ.get("FFPROBE_PATH", "ffprobe"), "-v", "error", "-protocol_whitelist", "file",
             "-f", "mov", "-select_streams", "V:0", "-i", str(file)]
    try:
        stream, = json.loads(subprocess.check_output([*probe, "-show_entries",
            "stream=width,height,avg_frame_rate,r_frame_rate,bit_rate,start_time,duration,field_order,sample_aspect_ratio:stream_side_data=rotation",
            "-of", "json"], timeout=20))["streams"]
        if (stream["width"] > 1280 or stream["height"] > 720 or stream["field_order"] != "progressive"
                or stream["width"] * 9 != stream["height"] * 16 or stream.get("sample_aspect_ratio") != "1:1"
                or any(info.get("rotation", 0) for info in stream.get("side_data_list", []))
                or int(stream["bit_rate"]) > 3500000
                or any(not 0 < Fraction(stream[key]) <= 30 for key in ("avg_frame_rate", "r_frame_rate"))):
            return False
        start = Fraction(stream["start_time"])
        end = start + Fraction(stream["duration"])
        max_gap = Fraction(2035, 1000)
        with tempfile.TemporaryFile(mode="w+t", encoding="ascii") as packets:
            subprocess.run([*probe, "-show_packets", "-show_entries", "packet=pts_time,flags",
                            "-of", "compact=p=0"], stdout=packets, check=True, timeout=120)
            packets.seek(0)
            previous = None
            for line in packets:
                fields = dict(field.split("=", 1) for field in line.strip().split("|") if "=" in field)
                if not fields.get("flags", "").startswith("K"):
                    continue
                stamp = Fraction(fields["pts_time"])
                if previous is None and abs(stamp - start) > Fraction(1, 15):
                    return False
                if previous is not None and not 0 < stamp - previous <= max_gap:
                    return False
                previous = stamp
            return previous is not None and 0 < end - previous <= max_gap
    except (OSError, ValueError, KeyError, ZeroDivisionError, subprocess.SubprocessError):
        return False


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


def save_media(file, digest, name, source_digest, upload_id, profile=None):
    with db(True) as c:
        ident = register(c, file, digest, name)
        c.execute("UPDATE media_originals SET media=? WHERE digest=?", (ident, source_digest))
        if profile:
            c.execute("INSERT OR REPLACE INTO media_renditions(original,profile,media) VALUES(?,?,?)",
                      (source_digest, profile, ident))
        audit(c, f"素材已校验并入库 · 上传 {upload_id}", "success")
    return dict(ok=True, id=str(ident), name=name, digest=digest, sourceDigest=source_digest, originalSaved=True)


def media_digest(file):
    checksum = hashlib.sha256()
    with file.open("rb") as stream:
        while chunk := stream.read(1024*1024):
            checksum.update(chunk)
    return checksum.hexdigest()


def save_original(file, digest, size, name, upload_id, profile):
    saved = ROOT / digest
    with db(True) as c:
        os.replace(file, saved)
        c.execute("INSERT OR IGNORE INTO media_originals(digest,size,name) VALUES(?,?,?)", (digest, size, name))
        audit(c, f"原片已核对 SHA-256 并保留 · 上传 {upload_id}", "success")
        if profile is None:
            existing = c.execute("""SELECT media.id,media.digest,media.name FROM media_originals
                                    JOIN media ON media.id=media_originals.media
                                    WHERE media_originals.digest=?""", (digest,)).fetchone()
        else:
            existing = c.execute("""SELECT media.id,media.digest,media.name FROM media_renditions
                                    JOIN media ON media.id=media_renditions.media
                                    WHERE original=? AND profile=?""", (digest, profile)).fetchone()
        if existing and (ROOT / existing["digest"]).is_file():
            c.execute("UPDATE media_originals SET media=? WHERE digest=?", (existing["id"], digest))
            return saved, dict(ok=True, id=str(existing["id"]), name=existing["name"], digest=existing["digest"],
                               sourceDigest=digest, originalSaved=True)
    return saved, None


def convert_media(ident, file, converted, name, source_digest, upload_id, profile):
    result = dict(ok=False, uploadFailure="MEDIA_DECODE", message="无法解码这份视频。请检查格式或文件是否损坏。")
    try:
        normalise_clip(file, converted, time.monotonic() + 7200, profile or "standard", MEDIA_FORMATS)
        if stream_copy_ready(converted):
            result = save_media(converted, media_digest(converted), name, source_digest, upload_id, profile)
    except ValueError as error:
        result = dict(ok=False, uploadFailure="MEDIA_SPACE", message=str(error))
    except subprocess.CalledProcessError:
        pass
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
    profile = request.headers.get("X-Live-Profile", "standard") if request.path.endswith("/lossless") else None
    if profile is not None and profile not in LIVE_PROFILES:
        return bad("请选择有效的直播规格。")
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
        original, existing = save_original(file, digest, size, name, upload_id, profile)
        original_saved = True
        if existing:
            return jsonify(existing)
        can_copy = (live_copy_ready(original) if profile == "standard" else
                    profile is None and (not accepts_conversion or stream_copy_ready(original)))
        if can_copy:
            return jsonify(save_media(original, digest, name, digest, upload_id, profile))
        with db() as c:
            same_name = c.execute(f"SELECT 1 FROM media WHERE name=? AND {VISIBLE_MEDIA}", (name,)).fetchone()
        if profile is not None and (profile != "standard" or same_name):
            name = f"{os.path.splitext(name)[0][:140]} · {LIVE_PROFILES[profile][-1]}.mp4"
        for old, (stamp, _) in list(imports.items()):
            if time.monotonic() - stamp > 12 * 3600:
                imports.pop(old, None)
        while len(imports) >= 128:
            imports.pop(next(iter(imports)))
        ident = secrets.token_hex(16)
        imports[ident] = (time.monotonic(), None)
        media_event(upload_id, f"收到 {received} 字节 · 开始转码", "info")
        try:
            threading.Thread(target=convert_media, args=(ident,original,converted,name,digest,upload_id,profile), daemon=True).start()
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
