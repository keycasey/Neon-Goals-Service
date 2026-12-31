const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { configure } = require('./configure-goal-brief-ai.cjs');

const now = new Date('2026-12-30T20:00:01.002Z');
const baseline = '# synthetic fixture\r\nOPENAI_API_KEY="fixture"\r\nOTHER="value # preserved"';

function fixture(t, contents = baseline) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-brief-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, contents, { mode: 0o600 });
  return file;
}

test('activates atomically, preserves unrelated settings, and retains the first cutoff', (t) => {
  const file = fixture(t);
  const cutoff = now.toISOString();
  assert.deepEqual(configure(file, 'activate', now), { enabled: true, cutoff });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const expected = baseline + '\r\nGOAL_BRIEF_AI_ENABLED=true\r\n'
    + 'GOAL_BRIEF_AI_CREATED_AFTER=' + cutoff + '\r\n';
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
  const inode = fs.statSync(file).ino;
  assert.deepEqual(configure(file, 'activate', new Date()), { enabled: true, cutoff });
  assert.equal(fs.statSync(file).ino, inode);
});

test('disable retains the cutoff and a new activation after rollback requires review', (t) => {
  const file = fixture(t);
  configure(file, 'activate', now);
  assert.deepEqual(configure(file, 'disable'), { enabled: false });
  const disabled = fs.readFileSync(file, 'utf8');
  assert.match(disabled, /GOAL_BRIEF_AI_CREATED_AFTER=2026-12-30T20:00:01.002Z/);
  assert.ok(disabled.endsWith('GOAL_BRIEF_AI_ENABLED=false\r\n'));
  assert.throws(() => configure(file, 'activate', now), /require review/);
  assert.equal(fs.readFileSync(file, 'utf8'), disabled);
});

test('missing key, preseeded cutoff and malformed activation do not modify files', (t) => {
  for (const contents of [
    'OTHER=value',
    baseline + '\r\nGOAL_BRIEF_AI_ENABLED=true',
    baseline + '\r\nGOAL_BRIEF_AI_CREATED_AFTER=2026-01-01T00:00:00.000Z',
    baseline + '\r\nGOAL_BRIEF_AI_ENABLED=true\r\nGOAL_BRIEF_AI_CREATED_AFTER=invalid',
  ]) {
    const file = fixture(t, contents);
    assert.throws(() => configure(file, 'activate', now));
    assert.equal(fs.readFileSync(file, 'utf8'), contents);
  }
});

test('refuses non-private files, symlinks and hard links', (t) => {
  const file = fixture(t);
  fs.chmodSync(file, 0o644);
  assert.throws(() => configure(file, 'activate', now), /private/);
  fs.chmodSync(file, 0o600);
  fs.symlinkSync(file, file + '.symlink');
  assert.throws(() => configure(file + '.symlink', 'activate', now), /regular/);
  fs.linkSync(file, file + '.link');
  assert.throws(() => configure(file, 'activate', now), /regular/);
  assert.equal(fs.readFileSync(file, 'utf8'), baseline);
});

test('preflight validates without changing the file', (t) => {
  const file = fixture(t);
  assert.deepEqual(configure(file, 'activate', now, true), { enabled: true, cutoff: now.toISOString() });
  assert.equal(fs.readFileSync(file, 'utf8'), baseline);
  assert.throws(() => configure(fixture(t, 'OTHER=value'), 'activate', now, true), /key is missing/);
});

test('deploy cutover uses the real writer, and failed health relaunches with AI off', (t) => {
  const { spawnSync } = require('node:child_process');
  const repo = path.join(__dirname, '..');
  const workflow = fs.readFileSync(path.join(repo, '.github/workflows/deploy.yml'), 'utf8');
  const start = workflow.indexOf('          launch_service()');
  const end = workflow.indexOf('          if command -v crontab', start);
  assert.ok(start > 0 && end > start);
  const cutover = workflow.slice(start, end)
    .replace('/tmp/neon-goals-supervisor.log', '"$FIXTURE/supervisor.log"');
  const prelude = `
    node() { command node "$REPO/$1" "${'\$'}{@:2}"; }
    nohup() { exec sleep 90; }
    sleep() { command sleep 0.03; }
    ss() { :; }
    curl() {
      if [[ "$*" != *oauth-protected-resource* ]]; then return 0; fi
      grep -E '^GOAL_BRIEF_AI_ENABLED=' .env | tail -1 | tr -d '\\r' >> "$FIXTURE/health-attempts"
      if [[ "$FAIL_ACTIVATION" == yes ]] && tail -1 "$FIXTURE/health-attempts" | grep -q '=true$'; then
        return 1
      fi
    }
    trap 'if [[ -n "${'\$'}{supervisor_pid:-}" ]]; then kill "$supervisor_pid" 2>/dev/null || true; fi' EXIT
    exec 8>/dev/null
  `;
  for (const [mode, fail, expectedStatus, expectedAttempts] of [
    ['activate', 'no', 0, ['true']],
    ['activate', 'yes', 1, ['true', 'false']],
    ['disable', 'no', 0, ['false']],
  ]) {
    const file = fixture(t);
    const dir = path.dirname(file);
    const result = spawnSync('bash', ['-e', '-c', prelude + cutover], {
      cwd: dir, encoding: 'utf8', timeout: 5_000,
      env: { ...process.env, FIXTURE: dir, REPO: repo, FAIL_ACTIVATION: fail, brief_mode: mode },
    });
    assert.equal(result.status, expectedStatus, result.error?.message ?? result.stderr);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'health-attempts'), 'utf8').trim().split('\n'),
      expectedAttempts.map((value) => 'GOAL_BRIEF_AI_ENABLED=' + value));
    if (fail === 'yes') assert.match(result.stdout, /recovered with AI disabled/);
    if (mode === 'activate') assert.match(fs.readFileSync(file, 'utf8'), /GOAL_BRIEF_AI_CREATED_AFTER=\d{4}-/);
  }
});
