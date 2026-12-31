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
