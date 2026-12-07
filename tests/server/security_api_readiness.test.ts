import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('Security validation helpers block SSRF hosts, unsafe schemes, and malformed symbols', async () => {
  const sec = await import('../../server/security');

  // SSRF / internal metadata / localhost blocks
  assert.equal(sec.isPrivateOrRestrictedHost('169.254.169.254'), true);
  assert.equal(sec.isPrivateOrRestrictedHost('127.0.0.1'), true);
  assert.equal(sec.isPrivateOrRestrictedHost('localhost'), true);
  assert.equal(sec.isPrivateOrRestrictedHost('metadata.google.internal'), true);
  assert.equal(sec.isPrivateOrRestrictedHost('10.0.0.5'), true);
  assert.equal(sec.isPrivateOrRestrictedHost('192.168.1.10'), true);
  assert.equal(sec.isPrivateOrRestrictedHost('::1'), true);
  assert.equal(sec.isPrivateOrRestrictedHost('api.massive.com'), false);

  // Massive URL allowlists
  assert.equal(sec.validateMassiveRestUrl('https://api.massive.com').ok, true);
  assert.equal(sec.validateMassiveRestUrl('http://169.254.169.254/latest/meta-data/').ok, false);
  assert.equal(sec.validateMassiveRestUrl('https://127.0.0.1:8080').ok, false);
  assert.equal(sec.validateMassiveWsUrl('wss://socket.massive.com').ok, true);
  assert.equal(sec.validateMassiveWsUrl('ws://localhost:3000').ok, false);

  // Public webhook URL guard
  assert.equal(sec.validatePublicWebhookUrl('https://hooks.example.com/alerts').ok, true);
  assert.equal(sec.validatePublicWebhookUrl('https://127.0.0.1/hook').ok, false);
  assert.equal(sec.validatePublicWebhookUrl('http://hooks.example.com/alerts').ok, false);

  // External link sanitization
  assert.equal(sec.sanitizeExternalHref('https://finance.example.com/news/1'), 'https://finance.example.com/news/1');
  assert.equal(sec.sanitizeExternalHref('javascript:alert(1)'), '#');
  assert.equal(sec.sanitizeExternalHref('data:text/html,<script>alert(1)</script>'), '#');

  // Symbol normalization
  assert.equal(sec.normalizeSymbol('nvda'), 'NVDA');
  assert.equal(sec.normalizeSymbol('btc-usd'), 'BTC-USD');
  assert.equal(sec.normalizeSymbol('../../etc/passwd'), null);
  assert.equal(sec.normalizeSymbol('SPY; DROP TABLE trades'), null);
});

test('Trades ledger schema, encrypted credential vault flagging, and live/paper provider config work cleanly', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-sec-'));
  process.env.QUANTPILOT_DB_PATH = path.join(tmpDir, 'test_sec.db');
  process.env.SESSION_SECRET = 'test_session_secret_for_vault_32chars';

  try {
    const dbMod = await import('../../server/db');
    const mdMod = await import('../../server/providers/marketData');
    const brMod = await import('../../server/providers/brokers');

    dbMod.initSchema();
    await dbMod.seedInitialData();

    // Verify `trades` ledger starts clean (no mock trades) and records real closed round-trips
    const initialTrades = dbMod.db
      .prepare(`SELECT pnl, side FROM trades WHERE account_id = 'paper_primary' ORDER BY exit_date ASC`)
      .all() as any[];
    assert.equal(initialTrades.length, 0);

    dbMod.executePaperOrderTx({
      clientOrderId: 'sec_test_buy_1',
      symbol: 'SPY',
      side: 'BUY',
      orderType: 'MARKET',
      qty: 2,
      marketPrice: 500,
      stopLoss: 490,
      takeProfit: 520,
      source: 'test',
    });
    dbMod.executePaperOrderTx({
      clientOrderId: 'sec_test_sell_1',
      symbol: 'SPY',
      side: 'SELL',
      orderType: 'MARKET',
      qty: 2,
      marketPrice: 505,
      source: 'test',
    });
    const tradeRows = dbMod.db
      .prepare(`SELECT pnl, side FROM trades WHERE account_id = 'paper_primary' ORDER BY exit_date ASC`)
      .all() as any[];
    assert.equal(tradeRows.length, 1);

    // Save Massive encrypted credentials and verify server config detects them without exposing secrets
    const enc = dbMod.encryptSecret(JSON.stringify({ apiKey: 'test_massive_key_123' }));
    dbMod.db
      .prepare(`UPDATE broker_connections SET enabled = 1, credentials_enc = ? WHERE provider = 'massive'`)
      .run(enc);
    const massiveCfg = mdMod.marketData.getMassiveConfig();
    assert.equal(massiveCfg.enabled, true);
    assert.equal(massiveCfg.credentialsUnreadable, false);

    // Simulate unreadable ciphertext (e.g. rotated SESSION_SECRET)
    dbMod.db
      .prepare(`UPDATE broker_connections SET credentials_enc = 'invalid:cipher:blob' WHERE provider = 'massive'`)
      .run();
    const corruptedCfg = mdMod.marketData.getMassiveConfig();
    assert.equal(corruptedCfg.credentialsUnreadable, true);
    assert.equal(corruptedCfg.enabled, false);

    // Verify active broker providers only include built-in paper engine and SnapTrade
    const providers = brMod.brokerService.getStatusAll().map((b) => b.provider);
    assert.deepEqual(providers, ['internal_paper', 'snaptrade']);

    // Verify owner passcode auth module (scrypt hashing, atomic one-time claim, env override, revocation, single-use WS tickets)
    delete process.env.ADMIN_PASSCODE;
    const authMod = await import('../../server/auth');
    const hashed = authMod.hashPasscode('quant-owner-pass-2026!');
    assert.equal(authMod.verifyPasscodeHash('quant-owner-pass-2026!', hashed), true);
    assert.equal(authMod.verifyPasscodeHash('wrong-passcode-value', hashed), false);

    assert.equal(authMod.getAuthStatus().requiresSetup, true);
    const shortClaim = authMod.claimOwnerPasscode('short');
    assert.equal(shortClaim.ok, false);
    if (!shortClaim.ok) assert.equal(shortClaim.status, 400);

    const firstClaim = authMod.claimOwnerPasscode('StrongOwnerPass!2026');
    assert.equal(firstClaim.ok, true);
    assert.equal(authMod.getAuthStatus().requiresSetup, false);
    assert.equal(authMod.getAuthStatus().source, 'claimed');

    // Second claim attempt must fail atomically with 409 Conflict
    const secondClaim = authMod.claimOwnerPasscode('AttackerPass!9999');
    assert.equal(secondClaim.ok, false);
    if (!secondClaim.ok) assert.equal(secondClaim.status, 409);

    if (firstClaim.ok) {
      assert.ok(authMod.verifySessionToken(firstClaim.token));
      // Revocation immediately invalidates the Bearer token
      authMod.revokeSessionToken(firstClaim.token);
      assert.equal(authMod.verifySessionToken(firstClaim.token), null);
    }

    // Wrong login fails with 401; valid claimed login succeeds
    const badLogin = authMod.verifyOwnerLogin('WrongPass!1234');
    assert.equal(badLogin.ok, false);
    if (!badLogin.ok) assert.equal(badLogin.status, 401);

    const claimedLogin = authMod.verifyOwnerLogin('StrongOwnerPass!2026');
    assert.equal(claimedLogin.ok, true);

    // Environment ADMIN_PASSCODE overrides claimed hash and invalidates prior claimed tokens
    process.env.ADMIN_PASSCODE = 'RailwayEnvSecret#2026';
    assert.equal(authMod.getAuthStatus().source, 'env');
    if (claimedLogin.ok) {
      assert.equal(authMod.verifySessionToken(claimedLogin.token), null);
    }
    const envLogin = authMod.verifyOwnerLogin('RailwayEnvSecret#2026');
    assert.equal(envLogin.ok, true);
    if (envLogin.ok) {
      assert.equal(authMod.verifySessionToken(envLogin.token)?.source, 'env');
    }
    delete process.env.ADMIN_PASSCODE;

    // Single-use WebSocket ticket can only be consumed once
    const { ticket } = authMod.issueWsTicket();
    assert.equal(authMod.consumeWsTicket(ticket), true);
    assert.equal(authMod.consumeWsTicket(ticket), false);
    assert.equal(authMod.consumeWsTicket('nonexistent-ticket'), false);

    // Verify resolveGeminiApiKey handles aliases, quotes, accidental prefixes, whitespace, and rejects placeholders
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevGoogleKey = process.env.GOOGLE_API_KEY;
    try {
      const brainMod = await import('../../server/aiBrain');
      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      assert.equal(brainMod.isGeminiConfigured(), false);

      process.env.GEMINI_API_KEY = '"MY_GEMINI_API_KEY"';
      assert.equal(brainMod.isGeminiConfigured(), false);

      process.env.GEMINI_API_KEY = '  "GEMINI_API_KEY=AIzaUnitTest123"  ';
      assert.equal(brainMod.getGeminiApiKey(), 'AIzaUnitTest123');
      assert.equal(brainMod.resolveGeminiApiKey().sourceVar, 'GEMINI_API_KEY');

      delete process.env.GEMINI_API_KEY;
      process.env.GOOGLE_API_KEY = 'AIzaAliasTest456';
      assert.equal(brainMod.getGeminiApiKey(), 'AIzaAliasTest456');
      assert.equal(brainMod.resolveGeminiApiKey().sourceVar, 'GOOGLE_API_KEY');
      delete process.env.GOOGLE_API_KEY;

      process.env['gemini_api_key '] = 'AIzaTrimmedName789';
      assert.equal(brainMod.getGeminiApiKey(), 'AIzaTrimmedName789');
      delete process.env['gemini_api_key '];

      // Non-array articleIds input to summarizeNewsWithAI must not throw TypeError
      process.env.GEMINI_API_KEY = 'unit_test_offline_placeholder';
      const aiMod = await import('../../server/aiAnalyst');
      const emptySummaries = await aiMod.summarizeNewsWithAI({ bad: 'object' } as any);
      assert.deepEqual(emptySummaries, []);
    } finally {
      delete process.env['gemini_api_key '];
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
      if (prevGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = prevGoogleKey;
    }

    dbMod.db.close();
  } finally {
    const pyMod = await import('../../server/pythonBridge');
    pyMod.pythonEngine.shutdown();
    delete process.env.ADMIN_PASSCODE;
    delete process.env.QUANTPILOT_DB_PATH;
    delete process.env.SESSION_SECRET;
    process.chdir(repoRoot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

