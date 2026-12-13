#!/usr/bin/env node
/**
 * Firestore 帳本 migration CLI。
 *
 * 用法:
 *   node scripts/firestore-migrate.js --mode dry-run   --source <sqlite>
 *   node scripts/firestore-migrate.js --mode import    --source <sqlite>
 *   node scripts/firestore-migrate.js --mode verify    --source <sqlite>
 *   node scripts/firestore-migrate.js --mode restore   --snapshot <snapshot.json>
 *   node scripts/firestore-migrate.js --mode verify-snapshot --snapshot <snapshot.json>
 *
 * 目標連線: --emulator-host host:port 或 --project <id>（可用環境變數）
 * 輸出: 加上 --json 取得機器可讀結果；輸出僅含 hash/counts，不含財務內容。
 */
const path = require('path');

function parseArgs(argv) {
    const args = { mode: null, json: false };
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (token === '--json') { args.json = true; continue; }
        if (token.startsWith('--')) {
            const key = token.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            const value = argv[i + 1];
            args[key] = value;
            i++;
        }
    }
    return args;
}

function configureTargetEnv(args, env) {
    if (args.emulatorHost) env.FIRESTORE_EMULATOR_HOST = args.emulatorHost;
    if (args.project) env.FIRESTORE_PROJECT_ID = args.project;
    if (args.database) env.FIRESTORE_DATABASE_ID = args.database;
}

function printHuman(out, result) {
    if (!result.ok) {
        out(`❌ ${result.error.code}: ${result.error.message}`);
        return;
    }
    const source = result.source || result.snapshot;
    out(`✅ mode=${result.mode} status=${result.status || 'ok'}`);
    if (source) {
        out(`   source digest=${source.digest}`);
        out(`   counts=${JSON.stringify(source.counts)} sequences=${JSON.stringify(source.sequences)}`);
    }
    if (result.verified !== undefined) out(`   verified=${result.verified}`);
    if (result.target) out(`   target digest=${result.target.digest}`);
}

/**
 * @returns {Promise<{exitCode:number, result:object}>}
 */
async function runCli(argv, io = {}) {
    const out = io.stdout || ((line) => console.log(line));
    const errOut = io.stderr || ((line) => console.error(line));
    const env = io.env || process.env;
    const args = parseArgs(argv);

    const emit = (result) => {
        if (args.json) out(JSON.stringify(result));
        else printHuman(out, result);
    };

    try {
        if (!args.mode) throw Object.assign(new Error('缺少 --mode'), { code: 'MISSING_MODE' });

        configureTargetEnv(args, env);

        // 延後 require，確保 env 已設定
        const firestoreLib = require('../server/firestore');
        const migration = require('../server/migration');

        if (args.mode === 'dry-run') {
            if (!args.source) throw Object.assign(new Error('dry-run 需要 --source'), { code: 'MISSING_SOURCE' });
            const before = migration.sha256File(args.source);
            const rows = migration.readSqliteRows(args.source);
            const after = migration.sha256File(args.source);
            if (before !== after) throw Object.assign(new Error('來源檔在讀取期間被修改'), { code: 'SOURCE_CHANGED' });
            const result = {
                ok: true,
                mode: 'dry-run',
                source: {
                    file_hash: before,
                    digest: migration.ledgerDigest(rows),
                    counts: migration.ledgerCounts(rows),
                    sequences: migration.normalizeLedger(rows).sequences,
                },
                writes_planned: 0,
            };
            emit(result);
            return { exitCode: 0, result };
        }

        if (args.mode === 'verify') {
            if (!args.source) throw Object.assign(new Error('verify 需要 --source'), { code: 'MISSING_SOURCE' });
            const before = migration.sha256File(args.source);
            const rows = migration.readSqliteRows(args.source);
            const after = migration.sha256File(args.source);
            if (before !== after) throw Object.assign(new Error('來源檔在讀取期間被修改'), { code: 'SOURCE_CHANGED' });

            const firestore = firestoreLib.getFirestore();
            const verification = await migration.verifyTarget(firestore, rows);
            const result = {
                ok: verification.ok,
                mode: 'verify',
                status: verification.ok ? 'match' : 'mismatch',
                source: {
                    file_hash: before,
                    digest: migration.ledgerDigest(rows),
                    counts: migration.ledgerCounts(rows),
                    sequences: migration.normalizeLedger(rows).sequences,
                },
                target: {
                    digest: verification.target_digest,
                    counts: verification.counts,
                    sequences: verification.sequences,
                },
                verified: verification.ok,
                problems: verification.problems,
            };
            emit(result);
            return { exitCode: result.ok ? 0 : 2, result };
        }

        if (args.mode === 'import') {
            if (!args.source) throw Object.assign(new Error('import 需要 --source'), { code: 'MISSING_SOURCE' });
            const before = migration.sha256File(args.source);
            const rows = migration.readSqliteRows(args.source);
            const digest = migration.ledgerDigest(rows);

            const firestore = firestoreLib.getFirestore();
            const importResult = await migration.importLedger(firestore, rows, {
                sourceHash: digest,
                sourceLabel: 'sqlite',
            });

            if (importResult.status === 'already-imported') {
                const verification = await migration.verifyTarget(firestore, rows);
                const after = migration.sha256File(args.source);
                if (before !== after) throw Object.assign(new Error('來源檔在匯入期間被修改'), { code: 'SOURCE_CHANGED' });
                const result = {
                    ok: verification.ok,
                    mode: 'import',
                    status: 'already-imported',
                    source: {
                        file_hash: before,
                        digest,
                        counts: migration.ledgerCounts(rows),
                        sequences: migration.normalizeLedger(rows).sequences,
                    },
                    target: {
                        digest: verification.target_digest,
                        counts: verification.counts,
                        sequences: verification.sequences,
                    },
                    verified: verification.ok,
                    problems: verification.problems,
                };
                emit(result);
                return { exitCode: result.ok ? 0 : 2, result };
            }

            const verification = await migration.verifyTarget(firestore, rows);
            const after = migration.sha256File(args.source);
            if (before !== after) throw Object.assign(new Error('來源檔在匯入期間被修改'), { code: 'SOURCE_CHANGED' });

            if (!verification.ok) {
                await migration.cleanupTarget(firestore);
                const result = {
                    ok: false,
                    mode: 'import',
                    status: 'rolled-back',
                    error: { code: 'VERIFY_FAILED', message: `匯入後核對失敗：${verification.problems.join('; ')}` },
                    source: { file_hash: before, digest },
                };
                emit(result);
                return { exitCode: 2, result };
            }

            const result = {
                ok: true,
                mode: 'import',
                status: 'imported',
                source: {
                    file_hash: before,
                    digest,
                    counts: migration.ledgerCounts(rows),
                    sequences: migration.normalizeLedger(rows).sequences,
                },
                target: {
                    digest: verification.target_digest,
                    counts: verification.counts,
                    sequences: verification.sequences,
                },
                verified: true,
            };
            emit(result);
            return { exitCode: 0, result };
        }

        if (args.mode === 'restore') {
            if (!args.snapshot) throw Object.assign(new Error('restore 需要 --snapshot'), { code: 'MISSING_SNAPSHOT' });
            const snapshot = migration.readSnapshotFile(args.snapshot);
            const firestore = firestoreLib.getFirestore();
            const importResult = await migration.importLedger(firestore, snapshot, {
                sourceHash: snapshot.digest,
                sourceLabel: `snapshot:${path.basename(args.snapshot)}`,
            });
            const verification = await migration.verifyTarget(firestore, snapshot);
            if (!verification.ok && importResult.status !== 'already-imported') {
                await migration.cleanupTarget(firestore);
                const result = {
                    ok: false,
                    mode: 'restore',
                    status: 'rolled-back',
                    error: { code: 'VERIFY_FAILED', message: `還原後核對失敗：${verification.problems.join('; ')}` },
                };
                emit(result);
                return { exitCode: 2, result };
            }
            const result = {
                ok: verification.ok,
                mode: 'restore',
                status: importResult.status,
                snapshot: { digest: snapshot.digest, counts: snapshot.counts, sequences: snapshot.sequences, snapshot_seq: snapshot.snapshot_seq },
                target: { digest: verification.target_digest, counts: verification.counts, sequences: verification.sequences },
                verified: verification.ok,
                problems: verification.problems,
            };
            emit(result);
            return { exitCode: result.ok ? 0 : 2, result };
        }

        if (args.mode === 'verify-snapshot') {
            if (!args.snapshot) throw Object.assign(new Error('verify-snapshot 需要 --snapshot'), { code: 'MISSING_SNAPSHOT' });
            const snapshot = migration.readSnapshotFile(args.snapshot);
            const firestore = firestoreLib.getFirestore();
            const verification = await migration.verifyTarget(firestore, snapshot);
            const result = {
                ok: verification.ok,
                mode: 'verify-snapshot',
                status: verification.ok ? 'match' : 'mismatch',
                snapshot: { digest: snapshot.digest, counts: snapshot.counts, sequences: snapshot.sequences, snapshot_seq: snapshot.snapshot_seq },
                target: { digest: verification.target_digest, counts: verification.counts, sequences: verification.sequences },
                verified: verification.ok,
                problems: verification.problems,
            };
            emit(result);
            return { exitCode: result.ok ? 0 : 2, result };
        }

        throw Object.assign(new Error(`未知 mode: ${args.mode}`), { code: 'UNKNOWN_MODE' });
    } catch (err) {
        const result = {
            ok: false,
            mode: args.mode || null,
            error: { code: err.code || 'ERROR', message: err.message },
        };
        emit(result);
        if (!args.json) errOut(`❌ ${result.error.code}: ${result.error.message}`);
        return { exitCode: 1, result };
    }
}

async function main() {
    const { exitCode } = await runCli(process.argv.slice(2));
    process.exit(exitCode);
}

if (require.main === module) {
    main();
}

module.exports = { runCli, parseArgs };
