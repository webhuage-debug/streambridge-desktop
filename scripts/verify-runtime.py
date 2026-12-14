"""Isolated, non-publishing regression for the packaged controller and worker."""
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import psutil
import pyotp

base = Path(__file__).resolve().parents[1] / "src" / "server"
sys.path.insert(0, str(base))
tmp = tempfile.TemporaryDirectory()
os.environ["SB_DATA"] = tmp.name
if not shutil.which("ffmpeg"):
    import imageio_ffmpeg
    os.environ["FFMPEG_PATH"] = imageio_ffmpeg.get_ffmpeg_exe()

from store import FF, initialize, db, ROOT
from controller import app

password = "fixture-" + os.urandom(8).hex()
initialize(password)
api = app.test_client()
headers = {"X-StreamBridge": "3"}
proc = None


def post(route, **data):
    result = api.post("/v1/"+route, data=data, headers=headers)
    assert result.status_code == 200, (route, result.status_code, result.json)
    return result.json


def state():
    data = api.get("/v1/snapshot", headers=headers).json
    return data["workspace"]


def wait(check, timeout=20):
    until = time.monotonic()+timeout
    while time.monotonic() < until:
        latest = state()
        if check(latest):
            return latest
        time.sleep(.35)
    raise AssertionError(latest)


def start():
    global proc
    proc = subprocess.Popen([sys.executable, "-B", str(base/"worker.py")])
    wait(lambda s:s["online"])


def shutdown():
    # Windows lacks Unix container teardown, so explicitly reap this fixture's children.
    children = psutil.Process(proc.pid).children(recursive=True)
    proc.terminate()
    proc.wait(timeout=15)
    for child in children:
        try:
            child.terminate()
        except psutil.NoSuchProcess:
            pass
    psutil.wait_procs(children, timeout=3)
    with db(True) as c:
        c.execute("UPDATE heartbeat SET beat=0")


def outputs(s):
    return s["tasks"][0]["outputs"]


def live(s):
    return all(r["state"] == "running" and r["received"] for r in outputs(s))


def control(command):
    task = state()["tasks"][0]
    post("control", id=task["id"], revision=task["revision"], command=command)


def interrupt():
    child = next(p for p in psutil.Process(proc.pid).children(recursive=True) if "-listen" in p.cmdline())
    child.terminate()
    child.wait(timeout=5)


def upload_clip(name, color, audio):
    path = ROOT / (color + ".mp4")
    command = [FF,"-nostdin","-v","error","-f","lavfi","-i",f"color=c={color}:s=320x180:r=25"]
    if audio:
        command += ["-f","lavfi","-i","sine=frequency=440:sample_rate=44100","-c:a","aac"]
    subprocess.run([*command,"-t","1.4","-c:v","libx264","-threads","1",str(path)], check=True, timeout=20)
    clip = path.read_bytes()
    path.unlink()
    digest = hashlib.sha256(clip).hexdigest()
    response = api.post("/v1/media/lossless",data=clip,headers={**headers,"X-SHA256":digest,"X-Filename":name})
    assert response.status_code == 200 and response.json["sourceDigest"] == digest, response.json
    return response.json["id"], digest, clip


def sample_frame(path, timecode):
    pixels = subprocess.check_output([FF,"-nostdin","-v","error","-ss",timecode,"-f","mov","-i",str(path),
                                      "-frames:v","1","-vf","scale=2:2","-pix_fmt","rgb24","-f","rawvideo","pipe:1"],timeout=20)
    return pixels[:3]


def verify_playlist_and_deletion():
    red, red_sha, red_bytes = upload_clip("Red.mp4", "red", False)
    blue, blue_sha, blue_bytes = upload_clip("Blue.mp4", "blue", True)
    post("job", name="playlist",asset=[blue,red],target="1",loop="off")
    view = wait(lambda s:s["tasks"][0]["playlist"]["state"] != "preparing", 40)
    task = view["tasks"][0]
    assert task["playlist"] == dict(state="ready",message="",names=["Blue.mp4","Red.mp4"]), task
    assert not any(a["name"] == "片单推流文件" for a in view["assets"])
    with db() as c:
        row = c.execute("SELECT m.digest FROM jobs j JOIN media m ON j.media=m.id WHERE j.id=?", (task["id"],)).fetchone()
    rendition = ROOT / row[0]
    assert rendition.is_file()
    rgb = sample_frame(rendition, "0.5")
    assert rgb[2] > 180 and rgb[0] < 40, rgb
    rgb = sample_frame(rendition, "1.9")
    assert rgb[0] > 180 and rgb[2] < 40, rgb
    subprocess.run([FF,"-nostdin","-v","error","-i",str(rendition),"-map","0:a:0","-f","null","-"],check=True,timeout=20)
    assert (ROOT / red_sha).read_bytes() == red_bytes and (ROOT / blue_sha).read_bytes() == blue_bytes
    assert api.post("/v1/media/delete",headers=headers,data=dict(kind="asset",digest=blue_sha)).status_code == 409
    control("start")
    wait(lambda s:outputs(s)[0]["state"] == "done")
    post("job", name="loop-playlist",asset=[blue,red],target="1",loop="on")
    wait(lambda s:s["tasks"][0]["playlist"]["state"] == "ready", 40)
    control("start")
    wait(lambda s:outputs(s)[0]["state"] == "running" and outputs(s)[0]["seconds"] >= 5)
    control("stop")
    wait(lambda s:outputs(s)[0]["state"] == "stopped")
    control("delete")
    assert rendition.exists()
    control("delete")
    assert not rendition.exists()
    post("media/delete",kind="asset",digest=blue_sha)
    assert (ROOT / blue_sha).is_file() and all(a["digest"] != blue_sha for a in state()["assets"])
    post("media/delete",kind="original",digest=blue_sha)
    assert not (ROOT / blue_sha).exists()
    post("media/delete",kind="original",digest=red_sha)
    assert (ROOT / red_sha).is_file() and any(a["digest"] == red_sha for a in state()["assets"])
    print("PASS ordered playlist, one-shot and loop, source protection and shared-file deletion",flush=True)


try:
    assert api.get("/v1/snapshot", headers=headers).status_code == 401
    headers["Authorization"] = post("login", username="sbadmin", password=password)["token"]
    start()
    post("rehearse")
    post("rehearse")
    assert len(state()["tasks"]) == 1
    media = state()["assets"][0]
    blob = (ROOT / media["digest"]).read_bytes()
    for code, digest in [(400, "bad"), (200, hashlib.sha256(blob).hexdigest())]:
        result = api.post("/v1/media", data=blob, headers={**headers, "X-SHA256":digest})
        assert result.status_code == code, (result.json, code)
    assert len(state()["assets"]) == 1
    post("job", name="recover", asset=media["id"], target=["1","2"], loop="on", recover="on")
    control("start")
    assert api.post("/v1/control", headers=headers, data=dict(id="2", revision="0", command="start")).status_code == 409
    assert api.post("/v1/control", headers=headers, data=dict(id="1", revision="0", command="start")).status_code == 409
    first = outputs(wait(live))
    assert not state()["tasks"][0]["canDelete"]
    assert api.post("/v1/control", headers=headers, data=dict(id="2", revision="1", command="delete")).status_code == 409
    print("PASS authentication, hash, duplicate start, destination conflict and two RTMP receivers", flush=True)
    interrupt()
    partial = outputs(wait(lambda s: any(o["state"]=="retry" for o in outputs(s))))
    survivor = next(i for i, r in enumerate(partial) if r["state"]=="running")
    recovered = outputs(wait(live))
    assert recovered[survivor]["run"] == first[survivor]["run"]
    assert recovered[survivor]["seconds"] > first[survivor]["seconds"]
    assert recovered[1-survivor]["run"] != first[1-survivor]["run"]
    print("PASS single receiver outage, surviving sibling, independent recovery", flush=True)
    shutdown()
    assert all(o["state"]=="offline" for o in outputs(state()))
    start()
    resumed = outputs(wait(live, 35))
    assert all(r["run"]!=s["run"] for r,s in zip(resumed,recovered))
    interrupt()
    wait(lambda s:any(o["state"]=="retry" for o in outputs(s)))
    control("stop")
    wait(lambda s:all(o["state"]=="stopped" for o in outputs(s)))
    shutdown()
    start()
    time.sleep(6)
    assert all(o["state"]=="stopped" for o in outputs(state()))
    print("PASS explicit recovery after restart and persistent manual stop during backoff", flush=True)
    post("job", name="manual", asset=media["id"], target="1", loop="on")
    control("start")
    wait(live)
    shutdown()
    start()
    wait(lambda s:outputs(s)[0]["state"]=="hold")
    post("job", name="once", asset=media["id"], target="1")
    control("start")
    wait(lambda s:outputs(s)[0]["state"]=="done")
    shutdown()
    start()
    assert outputs(state())[0]["state"]=="done"
    before = state()
    finished = before["tasks"][0]
    assert finished["canDelete"]
    assert api.post("/v1/control", headers=headers,
                    data=dict(id=finished["id"], revision="0", command="delete")).status_code == 409
    control("delete")
    after = state()
    assert after["tasks"] == before["tasks"][1:]
    assert [asset["digest"] for asset in after["assets"]] == [asset["digest"] for asset in before["assets"]]
    assert after["targets"] == before["targets"]
    assert api.post("/v1/control", headers=headers,
                    data=dict(id=finished["id"], revision=finished["revision"], command="start")).status_code == 409
    events = api.get("/v1/snapshot", query_string={"job": finished["id"]}, headers=headers).json["events"]
    assert events[0]["action"] == "已从列表删除任务" and len(events) > 1
    seed = post("account", action="bind", password=password)["seed"]
    post("account", action="confirm", password=password, newcode=pyotp.TOTP(seed).now())
    assert api.get("/v1/snapshot", headers=headers).status_code==401
    headers["Authorization"] = post("login", username="sbadmin", password=password, code=pyotp.TOTP(seed).now())["token"]
    assert state()["online"]
    print("PASS manual recovery hold, one-shot completion and MFA invalidation", flush=True)
    verify_playlist_and_deletion()
finally:
    if proc and proc.poll() is None:
        shutdown()
    tmp.cleanup()
