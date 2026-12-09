import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('Phase 6 Security & Ops: SESSION_SECRET prod enforcement, SigV4 S3 signing, .gitignore & backup verification', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-phase6-'));
  const prevCwd = process.cwd();
  const prevPythonPath = process.env.PYTHONPATH;

  try {
    // 1. Verify .gitignore excludes local database and backup artifacts
    const gitignore = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8');
    for (const pattern of ['data/', 'backups/', '*.db', '*.db-wal', '*.db-shm']) {
      assert.ok(gitignore.includes(pattern), `.gitignore missing ${pattern}`);
    }

    // 2. Verify Dockerfile pins exact Node version + npm ci
    const dockerfile = fs.readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /FROM node:22\.23\.5-bookworm-slim AS base/);
    assert.match(dockerfile, /COPY package\.json package-lock\.json/);
    assert.match(dockerfile, /RUN npm ci --include=dev/);
    assert.ok(fs.existsSync(path.join(repoRoot, 'package-lock.json')), 'package-lock.json must exist');

    // 3. Verify production boot fails fast if SESSION_SECRET is unset or < 32 chars
    const shortDbPath = path.join(tmpDir, 'short.db');
    assert.throws(
      () => {
        execFileSync(
          process.execPath,
          ['--import', 'tsx', '-e', "import './server/db.ts';"],
          {
            cwd: repoRoot,
            env: {
              ...process.env,
              NODE_ENV: 'production',
              SESSION_SECRET: 'too_short_secret',
              QUANTPILOT_DB_PATH: shortDbPath,
            },
            stdio: 'pipe',
          }
        );
      },
      (err: any) => {
        const stderr = String(err?.stderr || '');
        return stderr.includes('SESSION_SECRET must be set to at least 32 characters in production');
      }
    );

    // Succeeds when SESSION_SECRET >= 32 chars
    const validDbPath = path.join(tmpDir, 'valid.db');
    execFileSync(
      process.execPath,
      ['--import', 'tsx', '-e', "import('./server/db.ts').then(m => { m.db.close(); process.exit(0); });"],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          SESSION_SECRET: 'a_very_strong_production_session_secret_32_plus_chars',
          QUANTPILOT_DB_PATH: validDbPath,
        },
        stdio: 'pipe',
      }
    );

    // 4. Verify zero-dependency SigV4 S3 request builder
    const s3Mod = await import('../../server/s3Backup');
    const signed = s3Mod.buildS3PutRequest({
      config: {
        bucket: 'qp-backups',
        region: 'us-east-1',
        endpoint: 'https://r2.example.com',
        prefix: 'prod/sqlite',
        accessKeyId: 'AKIAEXAMPLE123',
        secretAccessKey: 'super_secret_key_for_test_signing_only',
        forcePathStyle: true,
      },
      fileName: 'quantpilot_manual_2026.db',
      body: Buffer.from('sqlite-binary-test-payload'),
      now: new Date('2026-12-08T12:00:00.000Z'),
    });

    assert.equal(signed.url, 'https://r2.example.com/qp-backups/prod/sqlite/quantpilot_manual_2026.db');
    assert.match(
      signed.headers.Authorization,
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123\/20261208\/us-east-1\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
    );
    assert.equal(signed.headers['x-amz-date'], '20261208T120000Z');

    // 5. Verify local backup creation + SHA-256 verification
    process.env.PYTHONPATH = prevPythonPath ? `${repoRoot}:${prevPythonPath}` : repoRoot;
    process.chdir(tmpDir);
    process.env.QUANTPILOT_DB_PATH = path.join(tmpDir, 'backup_src.db');
    process.env.QUANTPILOT_BACKUP_DIR = path.join(tmpDir, 'backups');

    const dbMod = await import('../../server/db');
    const pbMod = await import('../../server/pythonBridge');
    const recMod = await import('../../server/recovery');
    try {
      dbMod.initSchema();
      await dbMod.seedInitialData();
      const backupRec = await recMod.createVerifiedBackup('manual');
      assert.equal(backupRec.verified, true);
      assert.equal(backupRec.dbChecksum.length, 64);
      assert.ok(backupRec.sizeBytes > 4096);
    } finally {
      pbMod.pythonEngine.shutdown();
    }
    // 6. Verify secret-like AI_MODEL values are rejected cleanly
    const prevAiModel = process.env.AI_MODEL;
    try {
      process.env.AI_MODEL = 'sk-or-v1-should-never-leak-into-readyz';
      const brainMod = await import('../../server/aiBrain');
      assert.equal(brainMod.getConfiguredAiModel(), brainMod.DEFAULT_AI_MODEL);
    } finally {
      if (prevAiModel === undefined) delete process.env.AI_MODEL;
      else process.env.AI_MODEL = prevAiModel;
    }
  } finally {
    process.chdir(prevCwd);
    if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prevPythonPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
