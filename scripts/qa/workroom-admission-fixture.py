"""Synthetic broker only. Run as mapped root in a NEW user + mount namespace."""
import json, os, pathlib, socket, struct, subprocess, time

assert os.getuid()==0 and "100000" in open("/proc/self/uid_map").read()
base=pathlib.Path("/run/neon-wr-service")
base.mkdir()
os.chown(base,0,1000)
base.chmod(0o750)
for case in ["bad-owner","withdraw","valid"]:
    proc=subprocess.Popen(["setpriv","--reuid=1000","--regid=1000","--clear-groups",
                           "node","scripts/qa/workroom-admission-fixture.cjs",case],
                          stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
    try:
        info=json.loads(proc.stdout.readline())
        path=base/f"{proc.pid}-{info['digest']}.sock"
        if case=="valid":
            time.sleep(26)
        with socket.socket(socket.AF_UNIX) as server:
            tmp=base/"pending"
            server.bind(str(tmp))
            os.chown(tmp,1000 if case=="bad-owner" else 0,1000)
            tmp.chmod(0o660)
            server.listen(1)
            tmp.rename(path)
            server.settimeout(0.6 if case=="bad-owner" else 4)
            if case=="bad-owner":
                try:
                    server.accept()
                    raise AssertionError("accepted non-root owner")
                except TimeoutError:
                    path.unlink()
            else:
                peer,_=server.accept()
                with peer:
                    assert struct.unpack("3i",peer.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))==(proc.pid,1000,1000)
                    peer.settimeout(4)
                    if case=="withdraw":
                        path.unlink()
                        assert peer.recv(1)==b""
                    else:
                        with peer.makefile("rb") as wire:
                            def send(**data):
                                peer.sendall(json.dumps(data).encode()+b"\n")
                                return json.loads(wire.readline())
                            intent=send(op="request",scope=info["scope"])
                            assert intent["scope"]==info["scope"]
                            loc=dict(transactionId=intent["transactionId"],messageId="666666666666666666")
                            assert send(op="bind",**loc)=={"ok":True}
                            assert send(op="check",**loc)==dict(intent,**loc)
                            assert wire.readline()==b""
                        path.unlink()
            # A new socket after withdrawal or completion must not rearm.
            with socket.socket(socket.AF_UNIX) as retry:
                retry.bind(str(tmp))
                os.chown(tmp,0,1000)
                tmp.chmod(0o660)
                retry.listen(1)
                tmp.rename(path)
                retry.settimeout(0.6)
                try:
                    retry.accept()
                    raise AssertionError("rearmed")
                except TimeoutError:
                    path.unlink()
        proc.communicate("done\n",timeout=6)
        assert proc.returncode==0
        print("PASS",case,flush=True)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
