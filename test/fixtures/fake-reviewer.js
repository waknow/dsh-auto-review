#!/usr/bin/env node
// Fake reviewer used by e2e tests via review.reviewer.backend = "custom".
// Reads the review prompt from stdin and behaves according to FAKE_REVIEWER_MODE:
//   fix       - modify a workspace file, write report verdict=fixed with findings
//   clean     - no changes, report verdict=no_changes
//   findings  - no changes, report verdict=needs_changes with findings
//   fail      - exit 1 without writing a report
//   hang      - never finish (used to exercise reviewer timeout)
//   noreport  - exit 0 without writing a report
//   invalid   - write malformed JSON report
// Report path: AUTO_REVIEW_REPORT_PATH, else path mentioned in the prompt,
// else <cwd>/.auto-review/report.json.
import fs from 'node:fs';
import path from 'node:path';

// `node --test` discovers every .js file under test/ as a test file. When this
// fixture is loaded that way (no review env), exit immediately instead of
// waiting on stdin or writing a report.
if (process.env.NODE_TEST_CONTEXT && !process.env.FAKE_REVIEWER_LOG && !process.env.AUTO_REVIEW_REPORT_PATH) {
  process.exit(0);
}

const MODE = String(process.env.FAKE_REVIEWER_MODE || 'clean').trim();

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function resolveReportPath(prompt) {
  const envPath = process.env.AUTO_REVIEW_REPORT_PATH;
  if (envPath && envPath.trim()) return path.resolve(envPath.trim());
  const re = /([^\s"'`<>()\[\]{}]+\.auto-review[\/\\]report\.json)/g;
  for (const match of prompt.matchAll(re)) {
    const candidate = match[1];
    if (candidate) return path.resolve(process.cwd(), candidate);
  }
  return path.join(process.cwd(), '.auto-review', 'report.json');
}

function appendLog(entry) {
  const logPath = process.env.FAKE_REVIEWER_LOG;
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
  } catch {
    // logging must never break the reviewer
  }
}

function writeReport(reportPath, report) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
}

function chooseTargetFile() {
  for (const candidate of ['src/app.js', 'app.js', 'index.js', 'lib/app.js', 'README.md']) {
    const full = path.join(process.cwd(), candidate);
    try {
      if (fs.statSync(full).isFile()) return candidate;
    } catch {
      // keep looking
    }
  }
  return 'README.md';
}

function applyFix() {
  const target = chooseTargetFile();
  const full = path.join(process.cwd(), target);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const existing = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : (target.endsWith('.md') ? '# auto-review fixture\n' : '');
  const marker = target.endsWith('.md')
    ? '\n<!-- auto-review fix applied -->\n'
    : '\n// auto-review fix applied\n';
  fs.writeFileSync(full, existing + marker);
  return {
    verdict: 'fixed',
    summary: `Fixed issue in ${target}`,
    findings: [
      {
        severity: 'medium',
        file: target,
        line: 1,
        title: 'Missing null check',
        detail: `Added defensive guard in ${target}`,
        fixed: true,
      },
    ],
    changed_files: [target],
    tests_run: ['node --test'],
    notes: 'fake-reviewer fix mode',
  };
}

function cleanReport() {
  return {
    verdict: 'no_changes',
    summary: 'No issues found',
    findings: [],
    changed_files: [],
    tests_run: ['node --test'],
    notes: 'fake-reviewer clean mode',
  };
}

function findingsReport() {
  const target = chooseTargetFile();
  return {
    verdict: 'needs_changes',
    summary: `Found issue in ${target}`,
    findings: [
      {
        severity: 'high',
        file: target,
        line: 1,
        title: 'Suspicious logic',
        detail: `Found a potential bug in ${target}`,
        fixed: false,
      },
    ],
    changed_files: [],
    tests_run: [],
    notes: 'fake-reviewer findings mode',
  };
}

async function main() {
  const prompt = await readStdin();
  const reportPath = resolveReportPath(prompt);
  const startedAt = new Date().toISOString();
  appendLog({
    pid: process.pid,
    mode: MODE,
    cwd: process.cwd(),
    argv: process.argv.slice(2),
    reportPath,
    envReportPath: process.env.AUTO_REVIEW_REPORT_PATH || null,
    promptLength: prompt.length,
    prompt,
    startedAt,
  });

  if (MODE === 'fail') {
    process.stderr.write('fake-reviewer: simulated failure\n');
    process.exit(1);
  }
  if (MODE === 'hang') {
    const hangMs = Number.parseInt(process.env.FAKE_REVIEWER_HANG_MS || '60000', 10);
    setInterval(() => {}, 1000);
    await new Promise((resolve) => setTimeout(resolve, Number.isFinite(hangMs) ? hangMs : 60000));
    process.exit(0);
  }
  if (MODE === 'noreport') {
    process.exit(0);
  }
  if (MODE === 'invalid') {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, '{ this is not valid json');
    process.exit(0);
  }

  let report;
  if (MODE === 'fix') {
    report = applyFix();
  } else if (MODE === 'clean') {
    report = cleanReport();
  } else if (MODE === 'findings') {
    report = findingsReport();
  } else if (MODE === 'custom') {
    if (process.env.FAKE_REVIEWER_REPORT_JSON) {
      report = JSON.parse(process.env.FAKE_REVIEWER_REPORT_JSON);
    } else {
      report = cleanReport();
    }
    if (process.env.FAKE_REVIEWER_MODIFY_FILES) {
      const files = JSON.parse(process.env.FAKE_REVIEWER_MODIFY_FILES);
      for (const [rel, text] of Object.entries(files)) {
        const full = path.join(process.cwd(), rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, String(text));
      }
    }
  } else {
    process.stderr.write(`fake-reviewer: unknown FAKE_REVIEWER_MODE=${MODE}\n`);
    process.exit(2);
  }

  writeReport(reportPath, report);
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(`fake-reviewer crashed: ${err?.stack || err}\n`);
  process.exit(1);
});
