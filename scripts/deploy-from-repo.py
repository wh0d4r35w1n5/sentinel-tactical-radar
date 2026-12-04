#!/usr/bin/env python3
# deploy-from-repo.py - the ONLY way code reaches /opt/sentinel (operator order 2026-11-04, Beau).
# Refreshes /opt/pushbot to GitHub main, copies every code file that differs into /opt/sentinel
# (backup first, syntax-checked, restored on failure), then restarts sentinel-rapid.
# Usage: sudo python3 /opt/sentinel/scripts/deploy-from-repo.py [--dry]
import os, re, shutil, subprocess, sys, time, hashlib
ROOT, PB, TS, DRY = '/opt/sentinel', '/opt/pushbot', time.strftime('%Y%m%d-%H%M%S'), '--dry' in sys.argv
# the official deploy follows the gate branch: origin/main is the older
# snapshot without hands-off.mjs, so resetting to main would deploy the
# ungated code on a fresh box or a restore. The branch carries the gate.
BRANCH = os.environ.get('SENTINEL_DEPLOY_BRANCH', 'hands-off-gate')
INC = re.compile('^(scripts/(?!node_modules/|__pycache__/|retired/|exchange/node_modules/).+\\.(mjs|js|cjs|py|sh)|scripts/(package(-lock)?\\.json|[\\w-]+\\.example\\.json)|deploy/.+|[^/]+\\.(mjs|js|html|css|cmd|webmanifest|txt|xml)|README\\.md|PITCH\\.md)$'); EXC = re.compile('(\\.bak|\\.pre-|\\.pre[a-z]*$|\\.old|\\.tmp$|\\.session|tg-config\\.json$|\\.env|secret|\\.pem$|\\.key$|keypair|wallet.*\\.json$|id_rsa|AGENTS\\.md$)', re.I)
g = lambda *a: subprocess.run(['sudo', '-u', 'ubuntu', 'git', '-C', PB, *a], capture_output=True, text=True)
if not os.path.exists(f'{PB}/deploy/SOURCE_OF_TRUTH.md'):
    sys.exit('refusing: the repo has no deploy/SOURCE_OF_TRUTH.md - the server snapshot was never published, deploying would overwrite newer server code')
subprocess.run(['systemctl', 'stop', 'sentinel-push.timer'])
try:
    g('fetch', 'origin', BRANCH, '-q'); g('reset', '--hard', 'origin/' + BRANCH, '-q')
    head = g('log', '-1', '--format=%h %s').stdout.strip(); print('repo', head)
    sha = lambda p: hashlib.sha1(open(p, 'rb').read()).hexdigest()
    # HANDS-OFF PRESERVATION (operator order 2026-12-04): a repo snapshot must
    # never downgrade the safety gate. origin/main was behind the box (Nov 5)
    # with an ungated exchange/bitget.mjs and no hands-off.mjs — the official
    # deploy would have silently removed the protection. The deployed gate wins:
    # copy it forward into the repo checkout before the diff walk, so a deploy
    # can only ever move the gate FORWARD.
    keep = ['scripts/hands-off.mjs', 'scripts/close-seat-venue.mjs', 'scripts/seat-close.py',
            'scripts/exchange/bitget.mjs', 'scripts/exchange/bybit.mjs',
            'scripts/bitget-watch.mjs', 'scripts/liq-guard.mjs', 'scripts/bitget-exec.mjs',
            'scripts/demo-armor.mjs', 'scripts/deploy-loop.mjs',
            'tests/adapter-gate.test.mjs', 'tests/hands-off.test.mjs', 'tests/machine-seat-pin.test.mjs',
            'tests/gate-wiring.test.mjs']
    kept = []
    for rel in keep:
        src, dst = os.path.join(ROOT, rel), os.path.join(PB, rel)
        if os.path.exists(src) and (not os.path.exists(dst) or sha(src) != sha(dst)):
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
            kept.append(rel)
    if kept: print('preserved the deployed gate over the repo snapshot:', ', '.join(kept))
    changed = []
    for dp, dn, fn in os.walk(PB):
        dn[:] = [d for d in dn if d not in ('node_modules', '.git', 'api', 'state', 'vendor', 'retired')]
        for f in fn:
            rel = os.path.relpath(os.path.join(dp, f), PB)
            if not INC.match(rel) or EXC.search(rel): continue
            src, dst = os.path.join(PB, rel), os.path.join(ROOT, rel)
            if not os.path.exists(dst) or sha(src) != sha(dst): changed.append(rel)
    print(len(changed), 'file(s) differ:', ', '.join(changed[:40]))
    if DRY or not changed: sys.exit(0)
    bdir = f'/opt/sentinel-archive/deploy-{TS}'
    for rel in changed:
        src, dst = os.path.join(PB, rel), os.path.join(ROOT, rel)
        if os.path.exists(dst): os.makedirs(os.path.dirname(f'{bdir}/{rel}'), exist_ok=True); shutil.copy2(dst, f'{bdir}/{rel}')
        os.makedirs(os.path.dirname(dst), exist_ok=True); shutil.copy2(src, dst)
        chk = ['node', '--check', dst] if dst.endswith(('.mjs', '.js', '.cjs')) else [sys.executable, '-m', 'py_compile', dst] if dst.endswith('.py') else None
        if chk and subprocess.run(chk, capture_output=True).returncode:
            if os.path.exists(f'{bdir}/{rel}'): shutil.copy2(f'{bdir}/{rel}', dst)
            print('SYNTAX FAIL - kept server version:', rel)
    # the gate must still be deployed and still be imported by the adapter
    gate_ok = os.path.exists(f'{ROOT}/scripts/hands-off.mjs') and \
        'hands-off.mjs' in open(f'{ROOT}/scripts/exchange/bitget.mjs', encoding='utf-8', errors='replace').read()
    if not gate_ok: print('GATE FAIL - the deployed adapter no longer imports the gate')
    open(f'{ROOT}/api/last-deploy.json', 'w').write('{"at": "%s", "repo": "%s", "files": %d, "gate": %s}' % (TS, head.replace('"', "'"), len(changed), 'true' if gate_ok else 'false'))
    subprocess.run(['systemctl', 'restart', 'sentinel-rapid'])
    subprocess.run([sys.executable, f'{ROOT}/scripts/code-drift.py'])
    print('deployed', len(changed), 'file(s); backups in', bdir, '; sentinel-rapid restarted; live-exec picks it up next loop')
finally:
    subprocess.run(['systemctl', 'start', 'sentinel-push.timer'])
