"""Run after build:deploy on Linux. No host paths are modified."""
import fcntl
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import textwrap
import time

repo = Path(__file__).resolve().parents[2]
workflow = (repo / '.github/workflows/deploy.yml').read_text()
start = workflow.index('          mkdir -p /home/ec2-user/.neon-goals')
end = workflow.index('          git reset --hard HEAD', start)
deploy = textwrap.dedent(workflow[start:end])
supervisor = (repo / 'scripts/run-service-supervisor.sh').read_text()
assert deploy.index('flock -w 300 8') < deploy.index('neon-workroom-recovery.hold')
assert 'git ' not in deploy

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    state = root / 'state'
    state.mkdir()
    lib = root / 'lib'
    lib.mkdir()
    marker = lib / 'neon-workroom-recovery.hold'
    lock = state / 'deploy.lock'

    def local(script):
        assert '/var/lib' in script and '/home/ec2-user/.neon-goals' in script
        return (script.replace('/var/lib', str(lib))
                .replace('/home/ec2-user/.neon-goals', str(state))
                .replace('/var/www/Neon-Goals-Service', str(repo)))

    def attempt():
        return sp.Popen(['bash', '-ec', local(deploy) + 'echo reached-reset'],
                        stdout=sp.PIPE, stderr=sp.PIPE, text=True)

    def expect(proc, allowed):
        out, _ = proc.communicate(timeout=6)
        assert (proc.returncode == 0) == allowed
        assert ('reached-reset' in out) == allowed

    expect(attempt(), True)
    holder = sp.Popen([sys.executable, '-c', """
import os, fcntl, sys, signal
with open(sys.argv[1], 'ab') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    print('locked', flush=True)
    assert input() == 'hold'
    parent = os.open(sys.argv[2], os.O_DIRECTORY | os.O_NOFOLLOW)
    os.mkdir('neon-workroom-recovery.hold', 0o700, dir_fd=parent)
    os.fsync(parent)
    print('held', flush=True)
    signal.pause()
""", str(lock), str(lib)], stdin=sp.PIPE, stdout=sp.PIPE, text=True)
    try:
        assert holder.stdout.readline().strip() == 'locked'
        waiting = attempt()
        time.sleep(.2)
        assert waiting.poll() is None
        holder.stdin.write('hold\n')
        holder.stdin.flush()
        assert holder.stdout.readline().strip() == 'held'
    finally:
        holder.kill()
        holder.wait()
    expect(waiting, False)
    expect(attempt(), False)
    assert marker.is_dir()
    print('PASS waiting and fresh deployment denied after last holder SIGKILL')

    # Run real supervisor with a narrow Node probe instead of an HTTP listener.
    probe = root / 'node'
    probe.write_text("""#!/bin/bash
set -eu
echo "${WORKROOM_OWNER_PAIRING_ENABLED-unset}" >> "$TRACE"
if [[ $(wc -l < "$TRACE") == 1 ]]; then exit 17; fi
exec /usr/bin/node - <<'NODE'
require('reflect-metadata');
const {ConfigService}=require('@nestjs/config');
const {WorkroomOwnerPairingRuntime}=require('./dist/src/modules/mcp/workroom-owner-pairing.runtime.js');
const runtime=new WorkroomOwnerPairingRuntime({},new ConfigService());
runtime.onModuleInit().then(()=>{
 if(runtime.isPairingActive() || runtime.hostControls()) process.exit(1);
 require('node:fs').appendFileSync(process.env.TRACE,'inactive\\n');
 setInterval(()=>{},1000);
}).catch(()=>process.exit(1));
NODE
""")
    probe.chmod(0o700)
    trace = root / 'trace'
    policy = state / 'workroom-pairing' / 'serving.json'
    policy.parent.mkdir()
    policy.write_text('invalid stale policy')
    env = dict(os.environ, TRACE=str(trace), PATH=str(root)+':'+os.environ['PATH'],
               WORKROOM_OWNER_PAIRING_ENABLED='true')
    proc = sp.Popen(['bash','-c',local(supervisor)],env=env)
    try:
        for _ in range(150):
            if trace.exists() and trace.read_text().endswith('inactive\n'):
                break
            time.sleep(.1)
        assert trace.read_text().splitlines() == ['false','false','inactive']
        assert marker.is_dir() and policy.read_text() == 'invalid stale policy'
    finally:
        proc.terminate()
        proc.wait(timeout=6)
    print('PASS supervisor restart keeps pairing disabled even with inherited true and stale policy')
    marker.rmdir()  # temporary fixture only
    marker.symlink_to('gone')
    expect(attempt(), False)
    marker.unlink()
    lib.rmdir()
    expect(attempt(), False)
    lib.mkdir()
    expect(attempt(), True)
    print('PASS dangling marker and missing parent denied; explicit fixture clearance permits deployment')
