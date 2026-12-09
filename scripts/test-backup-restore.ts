import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-backup-test-'));
  const dbPath = path.join(tmpDir, 'primary.db');
  const backupPath = path.join(tmpDir, 'snapshot.db');
  const restorePath = path.join(tmpDir, 'restored.db');

  process.env.QUANTPILOT_DB_PATH = dbPath;
  process.env.QUANTPILOT_BACKUP_DIR = path.join(tmpDir, 'backups');

  let pythonEngine: { shutdown: () => void } | null = null;
  try {
    const dbMod = await import('../server/db');
    const pbMod = await import('../server/pythonBridge');
    pythonEngine = pbMod.pythonEngine;

    dbMod.initSchema();
    await dbMod.seedInitialData();

    // Write deterministic marker trade/setting so restore equivalence can be asserted
    dbMod.setSetting('trading', 'trading', { feeBps: 5, slippageBps: 5, backupSmokeTag: 'verified_v3' });

    const beforeStrats = (dbMod.db.prepare(`SELECT COUNT(*) as c FROM strategies`).get() as { c: number }).c;
    const beforeMigs = (dbMod.db.prepare(`SELECT COUNT(*) as c FROM schema_migrations`).get() as { c: number }).c;

    // 1. Perform SQLite online backup
    await dbMod.db.backup(backupPath);
    const snapBytes = fs.readFileSync(backupPath);
    const snapHash = createHash('sha256').update(snapBytes).digest('hex');
    assert.ok(snapBytes.length > 4096, 'Backup file should be non-empty');

    // 2. Copy backup into fresh restore target path (simulating disaster recovery onto fresh volume)
    fs.copyFileSync(backupPath, restorePath);
    const restoredBytes = fs.readFileSync(restorePath);
    const restoredHash = createHash('sha256').update(restoredBytes).digest('hex');
    assert.equal(restoredHash, snapHash, 'Restored DB SHA-256 must match backup snapshot');

    // 3. Open restored DB, check integrity and verify tables & marker data
    const restoredDb = new Database(restorePath, { readonly: true, fileMustExist: true });
    try {
      const integrity = restoredDb.pragma('integrity_check', { simple: true });
      assert.equal(String(integrity).toLowerCase(), 'ok', 'Restored DB failed PRAGMA integrity_check');

      const afterStrats = (restoredDb.prepare(`SELECT COUNT(*) as c FROM strategies`).get() as { c: number }).c;
      const afterMigs = (restoredDb.prepare(`SELECT COUNT(*) as c FROM schema_migrations`).get() as { c: number }).c;
      const tagRow = restoredDb.prepare(`SELECT value_json FROM settings WHERE key = 'trading'`).get() as { value_json: string };
      const parsed = JSON.parse(tagRow.value_json);

      assert.equal(afterStrats, beforeStrats, 'Restored strategies count mismatch');
      assert.equal(afterMigs, beforeMigs, 'Restored schema_migrations count mismatch');
      assert.equal(parsed.backupSmokeTag, 'verified_v3', 'Restored settings payload mismatch');
    } finally {
      restoredDb.close();
    }

    dbMod.db.close();
    console.log(
      JSON.stringify({
        ok: true,
        backupSizeBytes: snapBytes.length,
        sha256: snapHash.slice(0, 16),
        strategiesVerified: beforeStrats,
        migrationsVerified: beforeMigs,
      })
    );
  } finally {
    try {
      pythonEngine?.shutdown();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Backup/restore verification failed:', err);
  process.exit(1);
});
