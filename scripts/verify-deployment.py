"""Runs only on an ephemeral GitHub-hosted Linux runner with Docker."""
import json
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


def deploy(**params):
    raw = subprocess.check_output(["python3","-I",str(root/"deploy.py")],
                                  input=json.dumps(dict(port=port, **params)).encode())
    response = json.loads(raw)
    assert response["ok"],response
    return response["result"]


plan = deploy(action="check")
assert not plan["install"] and not plan["existing"]
assert not deploy(action="diagnose")["reachable"]
assert deploy(action="install",install=False,files=files,password=password)["ready"]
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
subprocess.run(["docker","restart","sb-desktop-17301-api"],check=True)
time.sleep(4)
login()
assert first==wait("running")
request("control",id="1",revision="1",command="stop")
wait("stopped")
print("PASS two local RTMP receivers across controller restart and manual stop",flush=True)
