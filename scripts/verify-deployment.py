"""Runs only on an ephemeral GitHub-hosted Linux runner with Docker."""
import json
import hashlib
import os
import secrets
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlencode

if os.getenv("SB_EPHEMERAL_RUNNER") != "1":
    sys.exit("Run this integration test on a disposable runner only.")

root = Path(__file__).resolve().parents[1] / "src/server"
port = 17301
password = secrets.token_hex(20)
files = {name:(root/name).read_text() for name in ("controller.py","store.py","worker.py")}
repo = root.parents[1]
legacy_worker = subprocess.check_output(["git", "-c", f"safe.directory={repo}", "show",
                                         "v1.0.1:src/server/worker.py"], cwd=repo, text=True)
legacy_files = {**files, "controller.py": files["controller.py"].replace(", mediaImport=True, losslessMedia=True", ""),
                "worker.py": legacy_worker}
controller_digest = hashlib.sha256(files["controller.py"].encode()).hexdigest()
worker_digest = hashlib.sha256(files["worker.py"].encode()).hexdigest()


def deploy_result(**params):
    raw = subprocess.check_output(["python3","-I",str(root/"deploy.py")],
                                  input=json.dumps(dict(port=port, **params)).encode())
    return json.loads(raw)


def deploy(**params):
    response = deploy_result(**params)
    assert response["ok"],response
    return response["result"]


plan = deploy(action="check")
assert not plan["install"] and not plan["existing"]
assert not deploy(action="diagnose")["reachable"]
assert deploy(action="install",install=False,files=legacy_files,password=password)["ready"]
assert deploy(action="diagnose") == {"reachable": True, "compatible": True, "online": True}
plan = deploy(action="check")
assert plan["existing"] and plan["initialized"]
assert deploy(action="install",install=False,instance=plan["instance"])["ready"]
print("PASS fresh and repeat deployment",flush=True)
headers = {"X-StreamBridge":"3"}


def request(route, **form):
    body = None if route=="snapshot" else urlencode(form).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/"+route,data=body,headers=headers)
    with urllib.request.urlopen(req,timeout=40) as response:
        return json.load(response)


def login():
    headers["Authorization"] = request("login", username="sbadmin",password=password)["token"]


def wait(status):
    for _ in range(65):
        outputs = request("snapshot")["workspace"]["tasks"][0]["outputs"]
        if len(outputs)==2 and all(o["state"]==status and (status!="running" or o["received"]) for o in outputs):
            return [o["run"] for o in outputs]
        time.sleep(.5)
    raise RuntimeError("Timed out waiting for "+status+" "+str([o["state"] for o in outputs]))


login()
request("rehearse")
request("control",id="1",revision="0",command="start")
first = wait("running")
plan = deploy(action="check", controllerDigest=controller_digest)
assert plan["upgrade"]
assert deploy(action="install", install=False, instance=plan["instance"], upgrade=True,
              controllerDigest=controller_digest, files=files)["ready"]
assert not deploy(action="check", controllerDigest=controller_digest)["upgrade"]
assert deploy(action="diagnose")["losslessMedia"]
login()
assert first==wait("running")
assert not request("snapshot")["workspace"]["adaptiveWorker"]
assert deploy(action="check", controllerDigest=controller_digest, workerDigest=worker_digest)["workerUpgrade"]
worker_args = dict(action="install", install=False, instance=plan["instance"], upgrade=True,
                   controllerDigest=controller_digest, workerDigest=worker_digest, files=files)
blocked = deploy_result(**worker_args)
assert not blocked["ok"] and "仍有推流" in blocked["message"], blocked
assert first==wait("running")
request("control",id="1",revision="1",command="stop")
wait("stopped")
assert deploy(**worker_args)["ready"]
assert deploy(action="diagnose")["targetProfiles"]
login()
assert request("snapshot")["workspace"]["adaptiveWorker"]
wait("stopped")
assert not deploy(action="check", controllerDigest=controller_digest, workerDigest=worker_digest)["upgrade"]
print("PASS management upgrade keeps the account, media and both active output run IDs",flush=True)
print("PASS worker upgrade refuses active streams, upgrades when idle and retains manually stopped outputs",flush=True)


def sample(codec, format):
    width = {"libvpx": 160, "libx265": 192, "mpeg4": 224, "libx264": 256}[codec]
    return subprocess.check_output(["docker", "exec", "sb-desktop-17301-api", "ffmpeg", "-v", "error",
                                    "-f", "lavfi", "-i", f"testsrc2=size={width}x96:rate=10", "-t", "1",
                                    "-an", "-c:v", codec, "-threads", "1", "-f", format, "pipe:1"])


def upload(data, name, profile=None):
    digest = hashlib.sha256(data).hexdigest()
    upload_headers = {**headers, "X-SHA256":digest, "X-Filename":name,"Content-Type":"application/octet-stream"}
    if profile:
        upload_headers["X-Live-Profile"] = profile
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/media/lossless", data=data, headers=upload_headers)
    with urllib.request.urlopen(req,timeout=40) as response:
        return json.load(response), digest


def imported(result):
    req = urllib.request.Request(f"http://127.0.0.1:{port}/v1/media/import/"+result["importId"],headers=headers)
    for _ in range(45):
        with urllib.request.urlopen(req,timeout=5) as response:
            status = json.load(response)
        if not status.get("processing"):
            return status
        time.sleep(.5)
    raise AssertionError("Timed out waiting for conversion")


for codec, format, extension in [("libvpx", "webm", "webm"), ("libx265", "matroska", "mkv"), ("mpeg4", "avi", "avi")]:
    source = sample(codec, format)
    result, digest = upload(source, "source."+extension)
    result = imported(result)
    assert result["originalSaved"] and result["sourceDigest"] == digest and result["digest"] != digest
    workspace = request("snapshot")["workspace"]
    assert any(a["name"] == "source."+extension for a in workspace["assets"]), workspace["assets"]
    assert {"digest": digest, "size": len(source), "name": "source."+extension,
            "assetId": result["id"], "keepsAsset": False} in workspace["originals"]
    assert subprocess.check_output(["docker", "exec", "sb-desktop-17301-api", "cat", "/data/"+digest]) == source
result, digest = upload(sample("libx264", "matroska"), "source-h264.mkv")
assert imported(result)["sourceDigest"] == digest
print("PASS imports of WebM/VP8, MKV/HEVC, AVI/MPEG-4 and MKV/H.264",flush=True)

container = "sb-desktop-17301-api"
long_gop = subprocess.check_output(["docker", "exec", container, "ffmpeg", "-v", "error",
    "-f", "lavfi", "-i", "color=c=blue:s=1440x810:r=30", "-t", "5", "-c:v", "libx264",
    "-threads", "1", "-g", "150", "-sc_threshold", "0", "-an", "-movflags", "frag_keyframe+empty_moov",
    "-f", "mp4", "pipe:1"])
outputs = []
for profile, width, height, fps, interval in [("standard", 1280, 720, 30, 2),
        ("x", 1280, 720, 30, 3), ("tiktok", 720, 1280, 25, 2)]:
    queued, digest = upload(long_gop, "wide-long-gop.mp4", profile)
    result = imported(queued)
    assert result["digest"] != digest and result["sourceDigest"] == digest
    outputs.append(result["digest"])
    file = "/data/" + result["digest"]
    probe = json.loads(subprocess.check_output(["docker", "exec", container, "ffprobe", "-v", "error",
        "-show_entries", "stream=codec_name,width,height,r_frame_rate", "-of", "json", file]))
    assert probe["streams"] == [dict(codec_name="h264", width=width, height=height, r_frame_rate=f"{fps}/1"),
                                dict(codec_name="aac", r_frame_rate="0/0")], probe
    packets = json.loads(subprocess.check_output(["docker", "exec", container, "ffprobe", "-v", "error",
        "-select_streams", "v:0", "-show_packets", "-show_entries", "packet=pts_time,flags", "-of", "json", file]))
    stamps = [float(packet["pts_time"]) for packet in packets["packets"] if packet["flags"].startswith("K")]
    assert stamps == list(range(0, 5, interval)), stamps
    reused, _ = upload(long_gop, "wide-long-gop.mp4", profile)
    assert reused["id"] == result["id"] and "importId" not in reused
assert len(set(outputs)) == 3
assert subprocess.check_output(["docker", "exec", container, "cat", "/data/" + digest]) == long_gop
print("PASS wide and long-GOP material produces three reusable platform renditions and preserves the original", flush=True)
