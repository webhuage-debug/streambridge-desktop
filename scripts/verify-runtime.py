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

from store import initialize, db, ROOT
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
    assert after["assets"] == before["assets"] and after["targets"] == before["targets"]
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
finally:
    if proc and proc.poll() is None:
        shutdown()
    tmp.cleanup()
