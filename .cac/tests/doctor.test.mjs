// # risk: high
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const CAC_CLI = path.join(REPO_ROOT, 'scripts', 'cac-base.mjs');
const REPO_DOCTOR = path.join(REPO_ROOT, '.cac', 'scripts', 'doctor.mjs');

const TMP_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'cac-doctor-test-'));
let seq = 0;
function nextDir(label) {
  seq += 1;
  return path.join(TMP_BASE, `${seq}-${label}`);
}

after(() => {
  fs.rmSync(TMP_BASE, { recursive: true, force: true });
});

function mergeEnv(overrideEnv) {
  if (!overrideEnv) return process.env;
  const merged = { ...process.env };
  if (process.platform === 'win32') {
    const overrideLower = new Set(Object.keys(overrideEnv).map((k) => k.toLowerCase()));
    for (const existingKey of Object.keys(merged)) {
      if (overrideLower.has(existingKey.toLowerCase())) {
        delete merged[existingKey];
      }
    }
  }
  for (const [k, v] of Object.entries(overrideEnv)) {
    if (v === undefined || v === null) delete merged[k];
    else merged[k] = String(v);
  }
  return merged;
}

function runNode(script, args = [], opts = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: opts.cwd || REPO_ROOT,
    env: mergeEnv(opts.env),
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function installTarget(label, extraFlags = []) {
  const dir = nextDir(label);
  const r = runNode(CAC_CLI, ['install', '--target', dir, ...extraFlags]);
  assert.equal(r.status, 0, `install failed: ${r.stderr}`);
  return dir;
}

describe('doctor.mjs integrity & health check contract', () => {
  test('freshly installed target passes both human doctor.mjs and doctor.mjs --json with exit code 0 (including CRLF invariance)', () => {
    const target = installTarget('fresh-clean');
    const targetDoctor = path.join(target, '.cac', 'scripts', 'doctor.mjs');

    // Human mode
    const rHuman = runNode(targetDoctor, [target]);
    assert.equal(rHuman.status, 0, `doctor human failed: ${rHuman.stderr}`);
    assert.match(rHuman.stdout, /✓/);
    assert.match(rHuman.stdout, /doctor: 通过/);

    // JSON mode (single-line JSON on stdout)
    const rJson = runNode(targetDoctor, ['--root', target, '--json']);
    assert.equal(rJson.status, 0, `doctor --json failed: ${rJson.stderr}`);
    const lines = rJson.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 1, 'doctor --json must emit single-line JSON on stdout');
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.code, 0);
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.detail.counts.bad, 0);
    assert.deepEqual(parsed.detail.errors, []);

    // CRLF line-ending conversion without content change MUST still pass LF-SHA256 check
    const ruleFile = path.join(target, '.cac', 'rules', 'domain-rulings.md');
    const lfText = fs.readFileSync(ruleFile, 'utf8').replace(/\r\n/g, '\n');
    fs.writeFileSync(ruleFile, lfText.replace(/\n/g, '\r\n'), 'utf8');
    const rCrlf = runNode(targetDoctor, [target, '--json']);
    assert.equal(rCrlf.status, 0, `CRLF-only difference should pass LF-SHA256: ${rCrlf.stdout}`);
  });

  test('tampering with any managed file content fails LF-SHA256 verification and exits non-zero', () => {
    const target = installTarget('tamper-managed', ['--with-harness']);
    const targetDoctor = path.join(target, '.cac', 'scripts', 'doctor.mjs');

    // Tamper with a core managed file
    const managedRel = '.cac/rules/domain-rulings.md';
    const managedFull = path.join(target, managedRel);
    fs.appendFileSync(managedFull, '\n<!-- unauthorized tamper -->\n', 'utf8');

    const rJson = runNode(targetDoctor, [target, '--json']);
    assert.notEqual(rJson.status, 0, 'tampered managed file must exit non-zero');
    const parsed = JSON.parse(rJson.stdout.trim());
    assert.equal(parsed.ok, false);
    assert.equal(parsed.status, 'violation');
    assert.ok(parsed.detail.counts.bad >= 1);
    assert.ok(
      parsed.detail.errors.some((e) => e.includes(managedRel) && (e.includes('篡改') || e.includes('漂移'))),
      `expected tamper error naming ${managedRel}, got: ${JSON.stringify(parsed.detail.errors)}`,
    );
    assert.ok(
      parsed.detail.errors.some((e) => e.includes('LF-SHA256')),
      `expected LF-SHA256 summary error, got: ${JSON.stringify(parsed.detail.errors)}`,
    );
  });

  test('deleting any registered manifest file fails missing-file check and exits non-zero', () => {
    const target = installTarget('missing-managed');
    const targetDoctor = path.join(target, '.cac', 'scripts', 'doctor.mjs');

    // Remove a registered managed file
    const deletedRel = '.cac/scripts/test-age.mjs';
    fs.rmSync(path.join(target, deletedRel), { force: true });

    const rJson = runNode(targetDoctor, [target, '--json']);
    assert.notEqual(rJson.status, 0, 'deleted registered file must exit non-zero');
    const parsed = JSON.parse(rJson.stdout.trim());
    assert.equal(parsed.ok, false);
    assert.ok(
      parsed.detail.errors.some((e) => e.includes(deletedRel) && (e.includes('缺件') || e.includes('缺失'))),
      `expected missing-file error for ${deletedRel}, got: ${JSON.stringify(parsed.detail.errors)}`,
    );
  });

  test('placing module-catalog.json without --with-harness fails contradiction check and passes once --with-harness is installed', () => {
    const target = installTarget('catalog-no-ext');
    const targetDoctor = path.join(target, '.cac', 'scripts', 'doctor.mjs');

    const catalogPath = path.join(target, '.cac', 'harness', 'module-catalog.json');
    fs.writeFileSync(catalogPath, JSON.stringify({ version: 1, modules: [] }, null, 2) + '\n', 'utf8');

    const rBad = runNode(targetDoctor, [target, '--json']);
    assert.notEqual(rBad.status, 0, 'module-catalog.json without harness/ext must exit non-zero');
    const badJson = JSON.parse(rBad.stdout.trim());
    assert.equal(badJson.ok, false);
    assert.ok(
      badJson.detail.errors.some((e) => e.includes('module-catalog.json') && e.includes('harness/ext')),
      `expected contradiction error mentioning module-catalog.json & harness/ext, got: ${JSON.stringify(badJson.detail.errors)}`,
    );

    // Installing --with-harness resolves the contradiction
    assert.equal(runNode(CAC_CLI, ['upgrade', '--target', target, '--with-harness']).status, 0);
    const rFixed = runNode(targetDoctor, [target, '--json']);
    assert.equal(rFixed.status, 0, `expected rc 0 after --with-harness: ${rFixed.stdout}`);
  });

  test('interrupted install.marker raises the very first error item and exits non-zero', () => {
    const target = nextDir('interrupted-marker');

    // Produce real interrupted marker via fault injection
    const rInject = runNode(CAC_CLI, ['install', '--target', target], {
      env: { CAC_SETUP_FAIL_AFTER: '2' },
    });
    assert.notEqual(rInject.status, 0);

    // Human mode: first check output on stderr must be the interrupted install.marker alarm
    const rHuman = runNode(REPO_DOCTOR, [target]);
    assert.notEqual(rHuman.status, 0);
    const firstErrLine = rHuman.stderr.trim().split(/\r?\n/)[0] || '';
    assert.match(firstErrLine, /^✗ .*install\.marker.*interrupted/);

    // JSON mode: detail.errors[0] must be the interrupted install.marker alarm
    const rJson = runNode(REPO_DOCTOR, [target, '--json']);
    assert.notEqual(rJson.status, 0);
    const parsed = JSON.parse(rJson.stdout.trim());
    assert.equal(parsed.ok, false);
    assert.ok(parsed.detail.errors.length >= 1);
    assert.match(parsed.detail.errors[0], /install\.marker.*interrupted/);
  });

  test('missing or empty .cac/rules/AGENTS.md fails doctor.mjs (exit non-zero) even when an external root AGENTS.md exists', () => {
    const target = installTarget('missing-hidden-agents');
    const targetDoctor = path.join(target, '.cac', 'scripts', 'doctor.mjs');
    const hiddenAgents = path.join(target, '.cac', 'rules', 'AGENTS.md');

    // Place an external root AGENTS.md to ensure root AGENTS.md cannot mask missing .cac/rules/AGENTS.md
    fs.writeFileSync(path.join(target, 'AGENTS.md'), '# External Tool Root AGENTS.md\n', 'utf8');

    // Case A: deleted .cac/rules/AGENTS.md -> exit non-zero
    fs.rmSync(hiddenAgents, { force: true });
    const rMissing = runNode(targetDoctor, [target, '--json']);
    assert.notEqual(rMissing.status, 0, 'missing .cac/rules/AGENTS.md must exit non-zero');
    const missingJson = JSON.parse(rMissing.stdout.trim());
    assert.equal(missingJson.ok, false);
    assert.ok(
      missingJson.detail.errors.some((e) => e.includes('.cac/rules/AGENTS.md') && (e.includes('缺失') || e.includes('空'))),
      `expected missing .cac/rules/AGENTS.md error, got: ${JSON.stringify(missingJson.detail.errors)}`,
    );

    // Case B: empty (0-byte) .cac/rules/AGENTS.md -> exit non-zero
    fs.writeFileSync(hiddenAgents, '', 'utf8');
    const rEmpty = runNode(targetDoctor, [target, '--json']);
    assert.notEqual(rEmpty.status, 0, 'empty .cac/rules/AGENTS.md must exit non-zero');
    const emptyJson = JSON.parse(rEmpty.stdout.trim());
    assert.equal(emptyJson.ok, false);
    assert.ok(
      emptyJson.detail.errors.some((e) => e.includes('.cac/rules/AGENTS.md') && (e.includes('缺失') || e.includes('空'))),
      `expected empty .cac/rules/AGENTS.md error, got: ${JSON.stringify(emptyJson.detail.errors)}`,
    );
  });

  test('[Red-lock HOST-CONTRACT §2] .cac/rules/AGENTS.md with paths: YAML frontmatter (LF & \\r\\n CRLF) fails doctor.mjs with exit 1 even when manifest SHA256 matches', () => {
    const target = installTarget('agents-paths-guard');
    const targetDoctor = path.join(target, '.cac', 'scripts', 'doctor.mjs');
    const hiddenAgents = path.join(target, '.cac', 'rules', 'AGENTS.md');
    const manifestPath = path.join(target, '.cac', 'FRAMEWORK-MANIFEST.json');
    const cleanBody = fs.readFileSync(hiddenAgents, 'utf8').replace(/\r\n/g, '\n');

    // Sync manifest LF-SHA256 for .cac/rules/AGENTS.md so ONLY the paths: frontmatter guard triggers exit 1
    const writeAgentsWithSyncedManifest = (rawText) => {
      fs.writeFileSync(hiddenAgents, rawText, 'utf8');
      const normBuf = Buffer.from(Buffer.from(rawText, 'utf8').filter((b) => b !== 0x0d));
      const sha256 = createHash('sha256').update(normBuf).digest('hex');
      const manifestObj = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const entry = manifestObj.files.find((f) => f.path === '.cac/rules/AGENTS.md');
      assert.ok(entry, 'expected .cac/rules/AGENTS.md in FRAMEWORK-MANIFEST.json');
      entry.sha256 = sha256;
      entry.bytes = normBuf.length;
      fs.writeFileSync(manifestPath, JSON.stringify(manifestObj, null, 2) + '\n', 'utf8');
    };

    // 1. LF block paths: frontmatter -> exit 1
    const lfPoisoned = ['---', 'paths:', '  - "src/**"', '---', '', cleanBody].join('\n');
    writeAgentsWithSyncedManifest(lfPoisoned);
    const rLfHuman = runNode(targetDoctor, [target]);
    assert.equal(rLfHuman.status, 1, `expected exit 1 on LF paths: frontmatter, got ${rLfHuman.status}`);
    assert.match(rLfHuman.stderr, /\.cac\/rules\/AGENTS\.md.*paths:/);

    const rLfJson = runNode(targetDoctor, [target, '--json']);
    assert.equal(rLfJson.status, 1);
    const lfParsed = JSON.parse(rLfJson.stdout.trim());
    assert.equal(lfParsed.ok, false);
    assert.equal(lfParsed.detail.errors.some((e) => e.includes('LF-SHA256')), false, 'manifest hash was synced; failure must come solely from paths: guard');
    assert.equal(
      lfParsed.detail.errors.some((e) => e.includes('.cac/rules/AGENTS.md') && e.includes('paths:')),
      true,
      `expected paths: frontmatter error in ${JSON.stringify(lfParsed.detail.errors)}`,
    );

    // 2. Windows CRLF (\r\n) block paths: frontmatter (with UTF-8 BOM) -> exit 1
    const crlfPoisoned = '\uFEFF' + ['---', 'paths:', '  - "src/**"', '---', '', cleanBody.replace(/\n/g, '\r\n')].join('\r\n');
    writeAgentsWithSyncedManifest(crlfPoisoned);
    const rCrlfJson = runNode(targetDoctor, [target, '--json']);
    assert.equal(rCrlfJson.status, 1, `expected exit 1 on CRLF paths: frontmatter, got ${rCrlfJson.status}`);
    const crlfParsed = JSON.parse(rCrlfJson.stdout.trim());
    assert.equal(crlfParsed.ok, false);
    assert.equal(
      crlfParsed.detail.errors.some((e) => e.includes('.cac/rules/AGENTS.md') && e.includes('paths:')),
      true,
    );

    // 3. CRLF inline flow paths: ["**"] -> exit 1
    const inlinePoisoned = ['---', 'paths: ["**"]', '---', '', cleanBody.replace(/\n/g, '\r\n')].join('\r\n');
    writeAgentsWithSyncedManifest(inlinePoisoned);
    const rInline = runNode(targetDoctor, [target, '--json']);
    assert.equal(rInline.status, 1);

    // 4. Restoring headerless .cac/rules/AGENTS.md -> passes cleanly (exit 0)
    writeAgentsWithSyncedManifest(cleanBody);
    const rClean = runNode(targetDoctor, [target, '--json']);
    assert.equal(rClean.status, 0, `expected exit 0 once paths: frontmatter is removed: ${rClean.stdout}`);
  });

  test('[Regression HOST-CONTRACT §2] .cac/rules/AGENTS.md with quoted "paths": or bare non-paths YAML frontmatter (including ---   \\r\\n trailing spaces) fails doctor.mjs with exit 1 when manifest SHA256 is synced', () => {
    const target = installTarget('agents-fm-edge-guard');
    const targetDoctor = path.join(target, '.cac', 'scripts', 'doctor.mjs');
    const hiddenAgents = path.join(target, '.cac', 'rules', 'AGENTS.md');
    const manifestPath = path.join(target, '.cac', 'FRAMEWORK-MANIFEST.json');
    const cleanBody = fs.readFileSync(hiddenAgents, 'utf8').replace(/\r\n/g, '\n');

    const writeAgentsWithSyncedManifest = (rawText) => {
      fs.writeFileSync(hiddenAgents, rawText, 'utf8');
      const normBuf = Buffer.from(Buffer.from(rawText, 'utf8').filter((b) => b !== 0x0d));
      const sha256 = createHash('sha256').update(normBuf).digest('hex');
      const manifestObj = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const entry = manifestObj.files.find((f) => f.path === '.cac/rules/AGENTS.md');
      assert.ok(entry, 'expected .cac/rules/AGENTS.md in FRAMEWORK-MANIFEST.json');
      entry.sha256 = sha256;
      entry.bytes = normBuf.length;
      fs.writeFileSync(manifestPath, JSON.stringify(manifestObj, null, 2) + '\n', 'utf8');
    };

    const forbiddenHeaders = [
      {
        label: 'double-quoted "paths": flow header (LF)',
        raw: ['---', '"paths": ["src/**"]', '---', '', cleanBody].join('\n'),
      },
      {
        label: 'double-quoted "paths": block header with trailing spaces & CRLF (---   \\r\\n)',
        raw: ['---   ', '"paths":', '  - "src/**"', '---   ', '', cleanBody.replace(/\n/g, '\r\n')].join('\r\n'),
      },
      {
        label: 'bare non-paths frontmatter (---\\ntitle: x\\n---)',
        raw: ['---', 'title: x', '---', '', cleanBody].join('\n'),
      },
      {
        label: 'BOM + bare non-paths frontmatter with trailing spaces & CRLF (---   \\r\\n)',
        raw: '\uFEFF' + ['---   ', 'title: x', '---   ', '', cleanBody.replace(/\n/g, '\r\n')].join('\r\n'),
      },
      {
        label: 'unclosed opening YAML fence with trailing spaces & CRLF',
        raw: ['---   ', 'title: unclosed', '', cleanBody.replace(/\n/g, '\r\n')].join('\r\n'),
      },
    ];

    for (let idx = 0; idx < forbiddenHeaders.length; idx += 1) {
      const { label, raw } = forbiddenHeaders[idx];
      writeAgentsWithSyncedManifest(raw);

      if (idx === 0) {
        const rHuman = runNode(targetDoctor, [target]);
        assert.equal(rHuman.status, 1, `expected human doctor exit 1 for ${label}, got ${rHuman.status}`);
      }

      const rJson = runNode(targetDoctor, [target, '--json']);
      assert.equal(rJson.status, 1, `expected json doctor exit 1 for ${label}, got ${rJson.status}: ${rJson.stdout}`);
      const parsed = JSON.parse(rJson.stdout.trim());
      assert.equal(parsed.ok, false);
      assert.equal(
        parsed.detail.errors.some((e) => e.includes('LF-SHA256')),
        false,
        `manifest SHA256 was synced for ${label}; failure must come strictly from frontmatter guard`,
      );
      assert.equal(
        parsed.detail.errors.some((e) => e.includes('.cac/rules/AGENTS.md')),
        true,
        `expected .cac/rules/AGENTS.md error for ${label}, got: ${JSON.stringify(parsed.detail.errors)}`,
      );
    }

    // Headerless .cac/rules/AGENTS.md containing a normal Markdown thematic break (`---`) in body must exit 0
    writeAgentsWithSyncedManifest(`${cleanBody}\n---\n`);
    const rCleanHr = runNode(targetDoctor, [target, '--json']);
    assert.equal(rCleanHr.status, 0, `expected exit 0 for headerless AGENTS.md with body thematic break: ${rCleanHr.stdout}`);
  });

  test('[Regression v1.2.0] doctor.mjs enforces all 7 core rules including workflow-orchestration.md (fails non-zero on delete or 0-byte empty even when FRAMEWORK-MANIFEST.json is synced)', () => {
    const target = installTarget('seventh-core-rule-guard');
    const targetDoctor = path.join(target, '.cac', 'scripts', 'doctor.mjs');
    const manifestPath = path.join(target, '.cac', 'FRAMEWORK-MANIFEST.json');
    const ruleRel = '.cac/rules/workflow-orchestration.md';
    const ruleFull = path.join(target, '.cac', 'rules', 'workflow-orchestration.md');

    const origRuleText = fs.readFileSync(ruleFull, 'utf8');
    const origManifestText = fs.readFileSync(manifestPath, 'utf8');

    // Baseline: all 7 core rules and 194 manifest entries pass in human & JSON mode
    const rBaseHuman = runNode(targetDoctor, [target]);
    assert.equal(rBaseHuman.status, 0, `baseline doctor failed: ${rBaseHuman.stderr}`);
    for (const ruleName of [
      'dev-workflow-details.md',
      'subagent-dispatch.md',
      'workflow-orchestration.md',
      'file-structure.md',
      'memory-systems.md',
      'design-detail.md',
      'domain-rulings.md',
    ]) {
      assert.match(rBaseHuman.stdout, new RegExp(`✓ rule ${ruleName.replace('.', '\\.')}`));
    }
    assert.match(rBaseHuman.stdout, /FRAMEWORK-MANIFEST\.json 全量比对 194 条 LF-SHA256 一致/);

    // Case 1: delete .cac/rules/workflow-orchestration.md AND filter it out of FRAMEWORK-MANIFEST.json
    // so manifest missing-file check cannot mask a missing CORE_RULES entry
    fs.rmSync(ruleFull, { force: true });
    const manifestWithoutRule = JSON.parse(origManifestText);
    manifestWithoutRule.files = manifestWithoutRule.files.filter((f) => f.path !== ruleRel);
    fs.writeFileSync(manifestPath, JSON.stringify(manifestWithoutRule, null, 2) + '\n', 'utf8');

    const rDeletedHuman = runNode(targetDoctor, [target]);
    assert.notEqual(rDeletedHuman.status, 0, 'deleting workflow-orchestration.md must cause doctor.mjs to exit non-zero');
    assert.match(rDeletedHuman.stderr, /workflow-orchestration\.md/);

    const rDeletedJson = runNode(targetDoctor, [target, '--json']);
    assert.notEqual(rDeletedJson.status, 0, 'doctor.mjs --json must exit non-zero when workflow-orchestration.md is deleted');
    const deletedParsed = JSON.parse(rDeletedJson.stdout.trim());
    assert.equal(deletedParsed.ok, false);
    assert.equal(
      deletedParsed.detail.errors.some((e) => e.includes('FRAMEWORK-MANIFEST.json')),
      false,
      `manifest was synced to isolate CORE_RULES check, got unexpected manifest error: ${JSON.stringify(deletedParsed.detail.errors)}`,
    );
    assert.equal(
      deletedParsed.detail.errors.some((e) => e.includes('workflow-orchestration.md') && (e.includes('缺失') || e.includes('空'))),
      true,
      `expected CORE_RULES error naming workflow-orchestration.md, got: ${JSON.stringify(deletedParsed.detail.errors)}`,
    );

    // Case 2: 0-byte empty .cac/rules/workflow-orchestration.md with synced manifest SHA256 -> still fails non-zero
    fs.writeFileSync(ruleFull, '', 'utf8');
    const emptySha = createHash('sha256').update(Buffer.alloc(0)).digest('hex');
    const manifestEmptyRule = JSON.parse(origManifestText);
    const entry = manifestEmptyRule.files.find((f) => f.path === ruleRel);
    assert.ok(entry, 'expected .cac/rules/workflow-orchestration.md in FRAMEWORK-MANIFEST.json');
    entry.sha256 = emptySha;
    entry.bytes = 0;
    fs.writeFileSync(manifestPath, JSON.stringify(manifestEmptyRule, null, 2) + '\n', 'utf8');

    const rEmptyJson = runNode(targetDoctor, [target, '--json']);
    assert.notEqual(rEmptyJson.status, 0, '0-byte workflow-orchestration.md must fail doctor.mjs');
    const emptyParsed = JSON.parse(rEmptyJson.stdout.trim());
    assert.equal(emptyParsed.ok, false);
    assert.equal(emptyParsed.detail.errors.some((e) => e.includes('LF-SHA256')), false);
    assert.equal(
      emptyParsed.detail.errors.some((e) => e.includes('workflow-orchestration.md') && (e.includes('缺失') || e.includes('空'))),
      true,
    );

    // Case 3: restoring file + manifest returns doctor.mjs to exit 0
    fs.writeFileSync(ruleFull, origRuleText, 'utf8');
    fs.writeFileSync(manifestPath, origManifestText, 'utf8');
    const rRestored = runNode(targetDoctor, [target, '--json']);
    assert.equal(rRestored.status, 0, `expected exit 0 after restoring workflow-orchestration.md: ${rRestored.stdout}`);
  });

  test('doctor.mjs supports --target <dir> and --target=<dir> identically to --root, and rejects duplicate or empty targets with exit 2', () => {
    const dirA = installTarget('doctor-target-a');
    const dirB = nextDir('doctor-target-b');
    const targetDoctor = path.join(dirA, '.cac', 'scripts', 'doctor.mjs');

    const rTargetSpace = runNode(targetDoctor, ['--target', dirA, '--json']);
    const rTargetEq = runNode(targetDoctor, [`--target=${dirA}`, '--json']);

    assert.equal(rTargetSpace.status, 0, rTargetSpace.stderr);
    assert.equal(rTargetEq.status, 0, rTargetEq.stderr);

    const pSpace = JSON.parse(rTargetSpace.stdout.trim());
    const pEq = JSON.parse(rTargetEq.stdout.trim());
    assert.equal(pSpace.ok, true);
    assert.equal(pEq.ok, true);
    assert.equal(pSpace.detail.counts.bad, 0);
    assert.deepEqual(pSpace.detail.counts, pEq.detail.counts);

    // Duplicate target combinations & missing value must fail fast with exit 2
    const invalidInvocations = [
      [dirA, '--target', dirB],
      ['--root', dirA, '--target', dirB],
      ['--target', dirA, '--root', dirB],
      [`--target=${dirA}`, `--target=${dirB}`],
      [`--root=${dirA}`, `--target=${dirB}`],
      ['--target'],
      ['--target='],
    ];
    for (const args of invalidInvocations) {
      const rBad = runNode(targetDoctor, args);
      assert.equal(
        rBad.status,
        2,
        `Expected doctor.mjs ${JSON.stringify(args)} to exit 2, got ${rBad.status} (stderr=${rBad.stderr})`,
      );
    }
  });

  test('doctor.mjs emits non-blocking .gitignore note for unignored downstream git repos, clears it when ignored/tracked, and obeys F-03 outer parent .git isolation', () => {
    const gitRun = (cwd, args) => spawnSync('git', args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    const initGitRepo = (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      gitRun(dir, ['init', '-b', 'main']);
      if (!fs.existsSync(path.join(dir, '.git'))) gitRun(dir, ['init']);
      gitRun(dir, ['config', 'user.email', 'tester@cac-base.local']);
      gitRun(dir, ['config', 'user.name', 'CacTester']);
      gitRun(dir, ['config', 'commit.gpgsign', 'false']);
      fs.writeFileSync(path.join(dir, 'README.md'), '# downstream repo\n', 'utf8');
      gitRun(dir, ['add', 'README.md']);
      const c = gitRun(dir, ['commit', '-m', 'chore: init repo']);
      assert.equal(c.status, 0, `git commit failed: ${c.stderr}`);
    };

    // 1. Downstream git repo with .cac/ installed and NOT ignored -> emits .gitignore note (still exit 0)
    const target = nextDir('doctor-gitignore-downstream');
    initGitRepo(target);
    assert.equal(runNode(CAC_CLI, ['install', '--target', target, '--json']).status, 0);
    const targetDoctor = path.join(target, '.cac', 'scripts', 'doctor.mjs');

    const rUnignoredJson = runNode(targetDoctor, ['--target', target, '--json']);
    assert.equal(rUnignoredJson.status, 0, `doctor must remain exit 0 for .gitignore note: ${rUnignoredJson.stderr}`);
    const unignoredParsed = JSON.parse(rUnignoredJson.stdout.trim());
    assert.equal(unignoredParsed.ok, true);
    assert.equal(
      unignoredParsed.detail.warnings.some((w) => w.includes('.gitignore') && w.includes('.cac/')),
      true,
      `expected .gitignore warning in JSON, got: ${JSON.stringify(unignoredParsed.detail.warnings)}`,
    );

    // 2. Adding /.cac/ to .gitignore suppresses the note
    fs.writeFileSync(path.join(target, '.gitignore'), '/.cac/\n', 'utf8');
    const rIgnoredJson = runNode(targetDoctor, ['--target', target, '--json']);
    assert.equal(rIgnoredJson.status, 0);
    const ignoredParsed = JSON.parse(rIgnoredJson.stdout.trim());
    assert.equal(
      ignoredParsed.detail.warnings.some((w) => w.includes('.gitignore')),
      false,
      `expected no .gitignore warning once /.cac/ is ignored, got: ${JSON.stringify(ignoredParsed.detail.warnings)}`,
    );

    // 3. Removing .gitignore and explicitly tracking .cac/settings.json also suppresses the note
    fs.rmSync(path.join(target, '.gitignore'), { force: true });
    assert.equal(gitRun(target, ['add', '.cac/settings.json']).status, 0);
    const rTrackedJson = runNode(targetDoctor, ['--target', target, '--json']);
    assert.equal(rTrackedJson.status, 0);
    const trackedParsed = JSON.parse(rTrackedJson.stdout.trim());
    assert.equal(
      trackedParsed.detail.warnings.some((w) => w.includes('.gitignore')),
      false,
      `expected no .gitignore warning once .cac/ is tracked, got: ${JSON.stringify(trackedParsed.detail.warnings)}`,
    );

    // 4. F-03 outer parent .git isolation: outer parent has .git, child dir has .cac/ without its own .git -> NO false .gitignore hint
    const outerParent = nextDir('doctor-f03-outer-parent');
    initGitRepo(outerParent);
    const uninitChild = path.join(outerParent, 'child-uninit');
    assert.equal(runNode(CAC_CLI, ['install', '--target', uninitChild, '--json']).status, 0);
    assert.equal(fs.existsSync(path.join(uninitChild, '.git')), false);

    const rF03Json = runNode(path.join(uninitChild, '.cac', 'scripts', 'doctor.mjs'), ['--target', uninitChild, '--json']);
    assert.equal(rF03Json.status, 0, rF03Json.stdout + rF03Json.stderr);
    const f03Parsed = JSON.parse(rF03Json.stdout.trim());
    assert.equal(f03Parsed.ok, true);
    assert.equal(
      f03Parsed.detail.warnings.some((w) => w.includes('.gitignore')),
      false,
      `F-03 outer parent .git must NOT trigger false .gitignore note on child without .git: ${JSON.stringify(f03Parsed.detail.warnings)}`,
    );
  });

  test('external cwd running setup.sh doctor --source-check and doctor.mjs --source-check exits 0 and checks setup.sh executable permission', () => {
    const extCwd = nextDir('doctor-ext-cwd');
    fs.mkdirSync(extCwd, { recursive: true });

    // Direct doctor.mjs --source-check --json from external cwd
    const rDocJson = runNode(REPO_DOCTOR, ['--source-check', '--json'], { cwd: extCwd });
    assert.equal(rDocJson.status, 0, `doctor.mjs --source-check from external cwd failed: ${rDocJson.stdout} ${rDocJson.stderr}`);
    const parsed = JSON.parse(rDocJson.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.detail.counts.bad, 0);
    assert.equal(
      fs.realpathSync.native(parsed.detail.root),
      fs.realpathSync.native(REPO_ROOT),
      `expected --source-check root to resolve to framework repo (${REPO_ROOT}), got ${parsed.detail.root}`,
    );
    assert.equal(
      parsed.detail.warnings.some((w) => w.includes('.gitignore')),
      false,
      'source repo --source-check must not emit downstream .gitignore warning',
    );

    if (process.platform !== 'win32') {
      const rSetupSh = spawnSync('bash', [path.join(REPO_ROOT, 'setup.sh'), 'doctor', '--source-check'], {
        cwd: extCwd,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
      });
      assert.equal(rSetupSh.status, 0, `setup.sh doctor --source-check from external cwd failed: ${rSetupSh.stdout} ${rSetupSh.stderr}`);
      assert.match(rSetupSh.stdout, /setup\.ps1 存在/);
      assert.match(rSetupSh.stdout, /setup\.sh 具备 POSIX 可执行权限 \(\+x\)/);
      assert.match(rSetupSh.stdout, /doctor: 通过/);
    } else {
      const rDocHuman = runNode(REPO_DOCTOR, ['--source-check'], { cwd: extCwd });
      assert.equal(rDocHuman.status, 0, `doctor.mjs --source-check human failed: ${rDocHuman.stderr}`);
      assert.match(rDocHuman.stdout, /setup\.ps1 存在/);
      assert.match(rDocHuman.stdout, /setup\.sh/);
    }
  });

  test('[Red-lock REQ-11] doctor.mjs whichCmd prioritizes Windows .cmd over extensionless POSIX shim and probeCliVersion blocks unsafe cmd.exe metacharacters', () => {
    const target = installTarget('doctor-req11-win-probe');
    const scratch = nextDir('doctor-req11-bins');
    const fakeHome = path.join(scratch, 'empty-home');
    const dualBinDir = path.join(scratch, 'dual-bin');
    const unsafeBinDir = path.join(scratch, 'dir&injected');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(dualBinDir, { recursive: true });
    fs.mkdirSync(unsafeBinDir, { recursive: true });

    // Place BOTH an extensionless POSIX shim `codeagent` and Windows wrapper `codeagent.cmd` in dualBinDir
    const shimPath = path.join(dualBinDir, 'codeagent');
    fs.writeFileSync(shimPath, '#!/bin/sh\necho WRONG_POSIX_SHIM\n', 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(shimPath, 0o644);
    const cmdPath = path.join(dualBinDir, 'codeagent.cmd');
    fs.writeFileSync(cmdPath, '@echo 9.9.9-win-cmd\r\n', 'utf8');

    // Place a `.cmd` inside a directory whose path contains cmd.exe metacharacter `&`
    const unsafeCmdPath = path.join(unsafeBinDir, 'codeagent.cmd');
    const canaryFile = path.join(scratch, 'cmd-injected.canary');
    fs.writeFileSync(unsafeCmdPath, '@echo 9.9.9-unsafe\r\n', 'utf8');

    if (process.platform === 'win32') {
      const targetDoctor = path.join(target, '.cac', 'scripts', 'doctor.mjs');
      const rWinDual = runNode(targetDoctor, ['--target', target], {
        env: {
          PATH: dualBinDir,
          PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1',
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          LOCALAPPDATA: fakeHome,
        },
      });
      assert.equal(rWinDual.status, 0, rWinDual.stderr);
      assert.match(
        rWinDual.stdout,
        /CodeAgent CLI 可用（codeagent: 9\.9\.9-win-cmd）/,
        `On win32, whichCmd must prefer codeagent.cmd over extensionless POSIX shim; got stdout:\n${rWinDual.stdout}`,
      );

      // Unsafe metacharacter directory: must NOT execute injected command or echo unsafe version via cmd.exe /c
      const rWinUnsafe = runNode(targetDoctor, ['--target', target], {
        env: {
          PATH: unsafeBinDir,
          PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1',
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          LOCALAPPDATA: fakeHome,
        },
      });
      assert.equal(rWinUnsafe.status, 0, rWinUnsafe.stderr);
      assert.equal(fs.existsSync(canaryFile), false, 'cmd.exe metacharacter injection must never execute');
      assert.doesNotMatch(
        rWinUnsafe.stdout,
        /9\.9\.9-unsafe/,
        `probeCliVersion must refuse to invoke cmd.exe /c on path containing unsafe metacharacter '&'; got:\n${rWinUnsafe.stdout}`,
      );
      return;
    }

    // Non-win32 host: simulate win32 platform inside an isolated child Node process with a fake ComSpec logger
    const fakeComspec = path.join(scratch, 'fake-comspec.sh');
    const comspecLog = path.join(scratch, 'comspec-calls.log');
    fs.writeFileSync(
      fakeComspec,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${comspecLog}"\necho "9.9.9-win-cmd"\n`,
      'utf8',
    );
    fs.chmodSync(fakeComspec, 0o755);

    const driver = path.join(scratch, 'win32-probe-driver.mjs');
    const doctorUrl = pathToFileURL(REPO_DOCTOR).href;
    fs.writeFileSync(
      driver,
      [
        `Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });`,
        `const { runDoctor } = await import(${JSON.stringify(doctorUrl)});`,
        `const rc = runDoctor(process.argv[2], { jsonMode: false, explicitRoot: true });`,
        `process.exit(rc);`,
      ].join('\n') + '\n',
      'utf8',
    );

    // Case A: dual-bin with extensionless `codeagent` + `codeagent.cmd` -> MUST prefer `codeagent.cmd` via ComSpec
    const rDual = runNode(driver, [target], {
      env: {
        PATH: dualBinDir,
        PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1',
        ComSpec: fakeComspec,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        LOCALAPPDATA: fakeHome,
      },
    });
    assert.equal(rDual.status, 0, `driver failed: ${rDual.stderr}`);
    const dualLog = fs.existsSync(comspecLog) ? fs.readFileSync(comspecLog, 'utf8') : '';
    assert.match(
      dualLog,
      /codeagent\.cmd/,
      `whichCmd on win32 must prefer codeagent.cmd over extensionless POSIX shim (ComSpec log was: ${JSON.stringify(dualLog)})`,
    );
    assert.match(
      rDual.stdout,
      /CodeAgent CLI 可用（codeagent: 9\.9\.9-win-cmd）/,
      `Expected version from codeagent.cmd in doctor output, got:\n${rDual.stdout}`,
    );

    // Case B: unsafe path containing cmd.exe metacharacter `&` -> probeCliVersion must NOT spawn ComSpec
    fs.rmSync(comspecLog, { force: true });
    const rUnsafe = runNode(driver, [target], {
      env: {
        PATH: unsafeBinDir,
        PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1',
        ComSpec: fakeComspec,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        LOCALAPPDATA: fakeHome,
      },
    });
    assert.equal(rUnsafe.status, 0, `unsafe driver failed: ${rUnsafe.stderr}`);
    const unsafeLog = fs.existsSync(comspecLog) ? fs.readFileSync(comspecLog, 'utf8') : '';
    assert.equal(
      unsafeLog.trim(),
      '',
      `probeCliVersion must block unsafe cmd.exe metacharacters ('&') before spawning ComSpec, but ComSpec was called with: ${JSON.stringify(unsafeLog)}`,
    );
  });
});
