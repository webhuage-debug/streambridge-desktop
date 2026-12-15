"""Run only through a verified SSH connection, with the deployment bundle on stdin."""
import fcntl
import hashlib
import json
import os
import platform
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

IMAGE = "ywsj/stream-bridge@sha256:e428439f4188d5ba27f36ac8c5de4ec2e77571643f05a3163f3323a7e8c0483a"
VERSION = "0.3.0"
FILES = ("store.py","controller.py","worker.py")
ENV = dict(PATH="/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL="C", DEBIAN_FRONTEND="noninteractive",
           DOCKER_HOST="unix:///var/run/docker.sock")
stage = "检查环境"


def run(*args, data=None, check=True, timeout=45):
    result = subprocess.run(args, input=data, env=ENV, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=timeout, check=check)
    return result.stdout.decode().strip()


def require(cond, reason):
    if not cond:
        raise ValueError(reason)


def install_engine(distro, suite):
    global stage
    stage = "安装 Docker，请检查官方源和 APT 状态"
    for pkg in ("docker.io","docker-ce","docker-ce-cli","podman-docker","containerd","containerd.io","runc"):
        require("Status: install ok installed" not in run("dpkg-query","-s",pkg,check=False),
                "检测到已有容器组件，请管理员核对。")
    require(not any(Path(x).exists() for x in ["/var/lib/docker","/var/lib/containerd"]), "已有容器数据。")
    apt = ["apt-get","-o","DPkg::Lock::Timeout=60","-o","Acquire::Retries=2"]
    install = [*apt,"install","--no-remove","--no-install-recommends","-y"]
    run(*apt,"update",timeout=240)
    run(*install,"ca-certificates","curl",timeout=240)
    url = "https://download.docker.com/linux/" + distro
    key = subprocess.check_output(["curl","--proto","=https","-fsS","--max-time","40",url+"/gpg"],env=ENV)
    require(hashlib.sha256(key).hexdigest()=="1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570",
            "Docker 仓库公钥发生变化，已中止。")
    asc = Path("/etc/apt/keyrings/streambridge-desktop.asc")
    source = Path("/etc/apt/sources.list.d/streambridge-desktop.sources")
    asc.parent.mkdir(exist_ok=True,mode=0o755)
    config = f"Types: deb\nURIs: {url}\nSuites: {suite}\nComponents: stable\nArchitectures: amd64\nSigned-By: {asc}\n"
    for item in [Path("/etc/apt/sources.list"), *source.parent.glob("*.list"), *source.parent.glob("*.sources")]:
        if item.exists() and item != source:
            require("download.docker.com/linux" not in item.read_text(), "已有 Docker 软件源，请管理员核对。")
    for file, content in [(asc,key),(source,config.encode())]:
        if file.exists():
            require(not file.is_symlink() and file.read_bytes()==content, "已有不同的软件源配置。")
        else:
            with file.open("xb") as dest:
                dest.write(content)
            file.chmod(0o644)
    run(*apt,"update",timeout=240)
    run(*install,"docker-ce","docker-ce-cli","containerd.io","docker-buildx-plugin","docker-compose-plugin",timeout=420)
    run("systemctl","enable","--now","docker")


def probe_health(port):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(f"http://127.0.0.1:{port}/health/live", timeout=3) as response:
        result = json.loads(response.read(8192))
    if not isinstance(result, dict):
        return {"compatible": False, "online": False}
    return {
        "compatible": result.get("service") == "streambridge" and result.get("version") == VERSION,
        "online": result.get("online") is True,
        **({"mediaImport": True} if result.get("mediaImport") is True else {}),
        **({"losslessMedia": True} if result.get("losslessMedia") is True else {}),
        **({"targetProfiles": True} if result.get("targetProfiles") is True else {}),
    }


def atomic_write(file, content, mode=0o600):
    pending = file.with_name(file.name + ".new")
    pending.unlink(missing_ok=True)
    with pending.open("xb") as output:
        output.write(content)
        output.flush()
        os.fsync(output.fileno())
    pending.chmod(mode)
    pending.replace(file)


def upgrade_controller(root, mark, desired, digest, api, port, running):
    manifest = root / "manifest"
    controller = root / "controller.py"
    backup = root / "controller.py.backup"
    previous = mark["hashes"]["controller.py"]
    if not mark.get("pendingController"):
        atomic_write(backup, controller.read_bytes())
        atomic_write(manifest, json.dumps({**mark,"pendingController":digest}).encode())
    require(hashlib.sha256(backup.read_bytes()).hexdigest()==previous, "原管理服务备份校验失败。")
    try:
        if running:
            run("docker","stop","-t","30",api,timeout=45)
        atomic_write(controller, desired, 0o644)
        if running is not None:
            run("docker","start",api)
            for _ in range(25):
                try:
                    if probe_health(port).get("losslessMedia"):
                        break
                except (OSError, ValueError):
                    pass
                time.sleep(1)
            else:
                raise ValueError("新版管理服务健康检查未通过。")
        updated = {**mark, "hashes":{**mark["hashes"],"controller.py":digest}}
        updated.pop("pendingController", None)
        atomic_write(manifest, json.dumps(updated).encode())
    except Exception:
        if running is not None:
            run("docker","stop","-t","15",api,check=False)
        atomic_write(controller, backup.read_bytes(), 0o644)
        mark.pop("pendingController", None)
        atomic_write(manifest, json.dumps(mark).encode())
        if running:
            run("docker","start",api)
        raise ValueError("管理服务升级未完成，已恢复原服务文件。请重新检查。") from None
    backup.unlink(missing_ok=True)


def runtime_status(root, query, args=()):
    with sqlite3.connect((root / "data/state.db").as_uri() + "?mode=ro", uri=True, timeout=5) as connection:
        return connection.execute(query, args).fetchone()


def require_idle(root):
    require(not runtime_status(root, """SELECT 1 FROM outputs WHERE wanted=1 OR
                state IN ('starting','running','stopping') LIMIT 1"""),
            "VPS 仍有推流或重试任务。执行服务升级已跳过，请在全部停止后重试。")


def upgrade_worker(root, mark, desired, digest, name, containers):
    require_idle(root)
    api, worker = name + "-api", name + "-worker"
    manifest, file, backup = (root / part for part in ("manifest", "worker.py", "worker.py.backup"))
    changed = False
    if containers.get(api):
        run("docker", "stop", "-t", "30", api, timeout=45)
    try:
        # Freeze job submissions before the final idle check.
        require_idle(root)
        if not mark.get("pendingWorker"):
            atomic_write(backup, file.read_bytes())
            atomic_write(manifest, json.dumps({**mark, "pendingWorker": digest}).encode())
        require(hashlib.sha256(backup.read_bytes()).hexdigest() == mark["hashes"]["worker.py"],
                "原执行服务备份校验失败。")
        try:
            changed = True
            if containers.get(worker):
                run("docker", "stop", "-t", "15", worker)
            atomic_write(file, desired, 0o644)
            if worker in containers:
                started = time.time()
                run("docker", "start", worker)
                for _ in range(25):
                    try:
                        if runtime_status(root, """SELECT 1 FROM worker_protocol p JOIN heartbeat h
                                           ON h.owner=p.owner WHERE p.id=1 AND h.beat>=?""", (started,)):
                            break
                    except sqlite3.OperationalError:
                        pass
                    time.sleep(1)
                else:
                    raise ValueError("新版执行服务未报告心跳。")
            updated = {**mark, "hashes": {**mark["hashes"], "worker.py": digest}}
            updated.pop("pendingWorker", None)
            atomic_write(manifest, json.dumps(updated).encode())
        except Exception:
            if changed and worker in containers:
                run("docker", "stop", "-t", "15", worker, check=False)
            atomic_write(file, backup.read_bytes(), 0o644)
            mark.pop("pendingWorker", None)
            atomic_write(manifest, json.dumps(mark).encode())
            if containers.get(worker):
                run("docker", "start", worker)
            raise ValueError("执行服务升级未完成，已恢复原服务文件。") from None
        backup.unlink(missing_ok=True)
        if worker in containers:
            containers[worker] = True
        return updated
    finally:
        if containers.get(api):
            run("docker", "start", api)


def main(p):
    global stage
    port = int(p["port"])
    require(1024<=port<=65535, "请选择 1024 至 65535 的管理端口。")
    if p["action"] == "diagnose":
        stage = "从 VPS 本机读取管理端口"
        try:
            return {"reachable": True, **probe_health(port)}
        except (OSError, ValueError):
            return {"reachable": False}
    require(platform.system()=="Linux" and platform.machine()=="x86_64", "需要 Linux x86-64。")
    require(os.getuid()==0, "部署需 root 登录。部署完成可用支持转发的普通 SSH 账号。")
    info = dict(line.split("=",1) for line in Path("/etc/os-release").read_text().splitlines() if "=" in line)
    distro, suite = [info.get(k,"").strip('"') for k in ("ID","VERSION_CODENAME")]
    docker = shutil.which("docker", path=ENV["PATH"])
    if not docker:
        require((distro,suite) in [("debian","bookworm"),("debian","trixie"),("ubuntu","noble")],
                "安装 Docker 仅支持 Debian 12、13 与 Ubuntu 24.04。")
    name = "sb-desktop-" + str(port)
    root = Path("/opt") / name
    if p["action"] == "install":
        guard = open("/run/lock/streambridge-desktop.lock","a")
        fcntl.flock(guard, fcntl.LOCK_EX|fcntl.LOCK_NB)
    require(not root.is_symlink(), "实例目录为符号链接，停止部署。")
    existing = root.exists()
    free = shutil.disk_usage("/opt").free // 1048576
    memory = int(next(s.split()[1] for s in Path("/proc/meminfo").read_text().splitlines()
                      if s.startswith("MemAvailable:"))) // 1024
    require(existing or (free>=2048 and memory>=640), "需要 2 GiB 可用磁盘与 640 MiB 可用内存。")
    instance = None
    needs_upgrade = False
    worker_upgrade = False
    if existing:
        require(root.stat().st_uid==0 and root.stat().st_mode & 0o777 == 0o700 and (root/"manifest").is_file(),
                "同名目录归属不明，保留原数据。")
        mark = json.loads((root/"manifest").read_text())
        instance = mark["instance"]
        require(mark["image"]==IMAGE and mark["version"]==VERSION and mark["port"]==port,
                "已有其他版本，不会自动升级。")
        for file in FILES:
            accepted = [mark["hashes"][file]]
            if file == "controller.py" and mark.get("pendingController"):
                accepted.append(mark["pendingController"])
            if file == "worker.py" and mark.get("pendingWorker"):
                accepted.append(mark["pendingWorker"])
            require(hashlib.sha256((root/file).read_bytes()).hexdigest() in accepted, "服务文件校验失败。")
        desired_digest = p.get("controllerDigest")
        require(not mark.get("pendingController") or mark["pendingController"]==desired_digest,
                "检测到未完成的升级，请用同一桌面版本重试。")
        needs_upgrade = bool(desired_digest and (mark.get("pendingController") or desired_digest != mark["hashes"]["controller.py"]))
        worker_digest = p.get("workerDigest")
        require(not mark.get("pendingWorker") or mark["pendingWorker"]==worker_digest,
                "检测到未完成的执行服务升级，请用同一桌面版本重试。")
        worker_upgrade = bool(worker_digest and (mark.get("pendingWorker") or worker_digest != mark["hashes"]["worker.py"]))
        require((root/"data/state.db").is_file() or not (root/"initialized").exists(), "数据库缺失，不会重新初始化。")
    else:
        with socket.socket() as test:
            try:
                test.bind(("127.0.0.1",port))
            except OSError:
                raise ValueError("端口已占用，请换一个端口或直接登录已有后台。")
    plan = dict(port=port,existing=existing,instance=instance,install=not bool(docker),version=VERSION,
                system=distro+" "+suite,free=free,memory=memory,cpus=os.cpu_count(),path=str(root),image=IMAGE,
                initialized=(root/"initialized").is_file(), upgrade=needs_upgrade or worker_upgrade, workerUpgrade=worker_upgrade)
    if docker:
        stage = "读取 Docker 服务版本"
        engine = run("docker","version","--format","{{.Server.Version}}")
        require(int(engine.split(".")[0])>=28, "需要 Docker 28 或以上版本，不会自动升级现有引擎。")
        plan["engine"] = engine
    if p["action"]=="check":
        return plan
    require(p["action"]=="install" and instance==p.get("instance") and p.get("install")==plan["install"],
            "环境已变化，请重新检查。")
    password = p.get("password","")
    require(plan["initialized"] or 12<=len(password)<=256,"请设置 12 至 256 个字符的后台密码。")
    if not docker:
        install_engine(distro,suite)
    os.umask(0o077)
    stage = "拉取固定版本镜像，请检查 Docker Hub 网络"
    if not run("docker","image","inspect",IMAGE,"--format","{{.Id}}",check=False):
        run("docker","pull","-q",IMAGE,timeout=480)
    stage = "核对容器归属"
    containers = {}
    for role in ("api","worker"):
        tag = name+"-"+role
        item = run("docker","inspect","--type","container",tag,check=False)
        records = json.loads(item or "[]")
        if records:
            config = records[0]
            require(existing and config["Config"]["Labels"].get("io.streambridge.instance")==instance
                    and config["Config"]["Image"]==IMAGE,"同名容器归属不符，已停止。")
            containers[tag] = config["State"]["Running"]
    stage = "创建独立服务目录"
    if worker_upgrade:
        stage = "升级执行服务"
        desired = p["files"]["worker.py"].encode()
        require(hashlib.sha256(desired).hexdigest()==worker_digest and p.get("upgrade") is True,
                "请重新检查并确认执行服务升级。")
        mark = upgrade_worker(root, mark, desired, worker_digest, name, containers)
    if needs_upgrade:
        stage = "升级管理服务"
        desired = p["files"]["controller.py"].encode()
        require(hashlib.sha256(desired).hexdigest()==desired_digest and p.get("upgrade") is True,
                "请重新检查并确认管理服务升级。")
        api = name + "-api"
        upgrade_controller(root, mark, desired, desired_digest, api, port, containers.get(api))
        if api in containers:
            containers[api] = True
    if not existing:
        instance = secrets.token_hex(16)
        staging = root.with_name(name+"-"+instance)
        staging.mkdir(mode=0o700)
        data = staging/"data"
        data.mkdir(mode=0o700)
        os.chown(data,65534,65534)
        hashes = {}
        for file in FILES:
            content = p["files"][file].encode()
            hashes[file] = hashlib.sha256(content).hexdigest()
            (staging/file).write_bytes(content)
            (staging/file).chmod(0o644)
        (staging/"manifest").write_text(json.dumps(dict(instance=instance,hashes=hashes,image=IMAGE,
                                                        version=VERSION,port=port)))
        require(not root.exists(), "实例目录已被其他操作创建。")
        staging.rename(root)
    opts = ["--user","65534:65534","--read-only","--cap-drop","ALL","--security-opt","no-new-privileges",
            "--tmpfs","/tmp:rw,nosuid,nodev,size=64m","--pids-limit","120","--memory","384m",
            "-e","PYTHONDONTWRITEBYTECODE=1","-w","/srv","-v",str(root/"data")+":/data"]
    for file in FILES:
        opts += ["-v",str(root/file)+":/srv/"+file+":ro"]
    if not plan["initialized"]:
        stage = "初始化管理员账号"
        run("docker","run","--rm","--network","none","-i",*opts,IMAGE,"python","-c",
            "import sys,store;store.initialize(sys.stdin.read())", data=password.encode())
        (root/"initialized").touch()
    for role in ("worker","api"):
        stage = "启动 " + role
        tag = name+"-"+role
        if tag in containers:
            if not containers[tag]:
                run("docker","start",tag)
            continue
        args = ["python","worker.py"]
        ports = []
        if role=="api":
            args = ["gunicorn","-w","1","--threads","6","--timeout","180","-b","0.0.0.0:5300","controller:app"]
            ports = ["-p",f"127.0.0.1:{port}:5300"]
        run("docker","run","-d","--name",tag,"--restart","unless-stopped","--init",
            "--label","io.streambridge.instance="+instance,"--log-opt","max-size=5m","--log-opt","max-file=2",
            *opts,*ports,IMAGE,*args)
    require(run("docker","port",name+"-api")==f"5300/tcp -> 127.0.0.1:{port}", "管理端口映射异常。")
    stage = "检查后台与推流服务心跳"
    for _ in range(35):
        try:
            result = probe_health(port)
            if result["compatible"] and result["online"] and (not worker_upgrade or result.get("targetProfiles")):
                return dict(ready=True)
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise ValueError("健康检查未通过，请重新检查部署状态。")


if __name__ == "__main__":
    try:
        print(json.dumps({"ok":True,"result":main(json.load(sys.stdin))}))
    except Exception as exc:
        message = str(exc) if type(exc) is ValueError else stage+"失败。请核对主机状态后重新检测。"
        print(json.dumps({"ok":False,"message":message}))
