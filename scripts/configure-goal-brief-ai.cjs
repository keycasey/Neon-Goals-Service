// Must run under the deployment lock, after the recovery hold check.
// This only persists config; it does not start or restart a service.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { isDeepStrictEqual } = require('node:util');
const { parse } = createRequire(require.resolve('@nestjs/config'))('dotenv');

const flag = 'GOAL_BRIEF_AI_ENABLED';
const cutoffKey = 'GOAL_BRIEF_AI_CREATED_AFTER';
const isCanonical = (value) => {
  const date = new Date(value);
  return typeof value === 'string' && Number.isFinite(+date) && date.toISOString() === value
    && /^\d{4}-/.test(value);
};

function configure(file, mode, now = new Date(), checkOnly = false) {
  if (!['activate', 'disable'].includes(mode)) throw new Error('Unknown config action');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600
      || stat.uid !== process.getuid()) {
    throw new Error('Expected a private, operator-owned regular environment file');
  }

  const original = fs.readFileSync(file, 'utf8');
  const current = parse(original);
  const oldFlag = current[flag];
  const oldCutoff = current[cutoffKey];
  if (mode === 'activate') {
    if (!current.OPENAI_API_KEY?.trim()) throw new Error('Provider key is missing');
    if (oldFlag === 'true' && isCanonical(oldCutoff)) return { enabled: true, cutoff: oldCutoff };
    if ((oldFlag !== undefined && oldFlag !== 'false') || oldCutoff !== undefined) {
      throw new Error('Existing rollout settings require review before activation');
    }
  }

  const enabled = mode === 'activate';
  const cutoff = enabled ? now.toISOString() : oldCutoff;
  if (enabled && !isCanonical(cutoff)) throw new Error('Invalid activation clock');
  const expected = { ...current, [flag]: String(enabled) };
  if (enabled) expected[cutoffKey] = cutoff;
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  // Append explicit values to avoid rewriting unrelated lines. Dotenv's last
  // assignment wins; validate with the exact production parser before writing.
  const updated = original + (original.endsWith('\n') || !original ? '' : newline)
    + flag + '=' + enabled + newline + (enabled ? cutoffKey + '=' + cutoff + newline : '');
  if (!isDeepStrictEqual(parse(updated), expected)) {
    throw new Error('Could not preserve unrelated environment settings');
  }
  if (checkOnly || isDeepStrictEqual(current, expected)) return enabled ? { enabled, cutoff } : { enabled };

  const scratch = fs.mkdtempSync(path.join(path.dirname(file), '.goal-brief-config-'));
  const candidate = path.join(scratch, 'env');
  try {
    const fd = fs.openSync(candidate, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, updated);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const latest = fs.lstatSync(file);
    if (latest.ino !== stat.ino || latest.dev !== stat.dev ||
        latest.mode !== stat.mode || latest.uid !== stat.uid || latest.nlink !== 1 ||
        fs.readFileSync(file, 'utf8') !== original) {
      throw new Error('Environment settings changed during update');
    }
    fs.renameSync(candidate, file);
  } finally {
    if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
    fs.rmdirSync(scratch);
  }
  return enabled ? { enabled, cutoff } : { enabled };
}

if (require.main === module) {
  try {
    const [, , mode, file] = process.argv;
    const checkOnly = process.argv[4] === '--check' && process.argv.length === 5;
    if (!file || (process.argv.length !== 4 && !checkOnly)) throw new Error('Expected action and environment path');
    const result = configure(file, mode, new Date(), checkOnly);
    if (!checkOnly) console.log(JSON.stringify(result));
  } catch {
    // Filesystem or parser errors may contain private paths or input.
    console.error('Goal brief configuration refused; verify file ownership, mode and rollout settings.');
    process.exitCode = 1;
  }
}

module.exports = { configure };
