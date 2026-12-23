import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AuditHashChainArtifact,
  ComplianceEvidenceDataSource,
  ComplianceEvidenceService,
  MANIFEST_FILENAME,
  MfaEnrollmentArtifact,
  RbacAccessMatrixArtifact,
  WebhookSecretRotationsArtifact,
  generateEd25519SigningConfig,
  verifyAuditHashChain,
  verifyComplianceBundle,
} from '../compliance-evidence.service';
import { verifyComplianceBundlePath } from '../verify-compliance-bundle';

function createMockDataSource(): ComplianceEvidenceDataSource {
  return {
    user: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'usr_1',
          email: 'alice@stellar-alerts.io',
          platformRole: 'platform_admin',
          mfaEnabled: true,
          createdAt: new Date('2026-01-10T00:00:00.000Z'),
          _count: { workspaces: 2, mfaRecoveryCodes: 8 },
        },
        {
          id: 'usr_2',
          email: 'bob@stellar-alerts.io',
          platformRole: 'secops',
          mfaEnabled: true,
          createdAt: new Date('2026-01-12T00:00:00.000Z'),
          _count: { workspaces: 1, mfaRecoveryCodes: 6 },
        },
        {
          id: 'usr_3',
          email: 'charlie@stellar-alerts.io',
          platformRole: 'user',
          mfaEnabled: false,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          _count: { workspaces: 1, mfaRecoveryCodes: 0 },
        },
      ]),
    },
    webhook: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'wh_1',
          userId: 'usr_1',
          keyVersion: 3,
          isActive: true,
          createdAt: new Date('2026-01-15T00:00:00.000Z'),
        },
        {
          id: 'wh_2',
          userId: 'usr_3',
          keyVersion: 1,
          isActive: false,
          createdAt: new Date('2026-02-05T00:00:00.000Z'),
        },
      ]),
    },
    platformAuditLog: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'log_1',
          actorId: 'usr_1',
          actorRole: 'platform_admin',
          action: 'webhook.secret.rotated',
          targetId: 'wh_1',
          metadata: { previousVersion: 2, newVersion: 3 },
          createdAt: new Date('2026-02-15T10:00:00.000Z'),
        },
        {
          id: 'log_2',
          actorId: 'usr_2',
          actorRole: 'secops',
          action: 'secops.incident.created',
          targetId: 'inc_99',
          metadata: { severity: 'high' },
          createdAt: new Date('2026-03-01T14:30:00.000Z'),
        },
      ]),
      create: vi.fn().mockResolvedValue({ id: 'log_audit_new' }),
    },
  };
}

const PERIOD = {
  from: new Date('2026-01-01T00:00:00.000Z'),
  to: new Date('2026-03-31T23:59:59.000Z'),
};

describe('ComplianceEvidenceService (#1161)', () => {
  it('assembles a deterministic SOC 2 Type II evidence bundle signed with Ed25519', async () => {
    const signingConfig = generateEd25519SigningConfig('test-key-2026-q1');
    const db = createMockDataSource();
    const service = new ComplianceEvidenceService({ prismaClient: db, signingConfig });

    const bundleA = await service.generateBundle(PERIOD);
    const bundleB = await service.generateBundle(PERIOD);

    // Determinism: identical inputs produce byte-identical manifest, hashes, and signature
    expect(bundleA.manifest.bundleId).toBe(bundleB.manifest.bundleId);
    expect(bundleA.manifest.signature).toBe(bundleB.manifest.signature);
    expect(bundleA.files).toEqual(bundleB.files);

    // Required artifacts are present
    const listedPaths = bundleA.manifest.files.map((f) => f.path);
    expect(listedPaths).toEqual([
      'audit-hash-chain.json',
      'mfa-enrollment-metrics.csv',
      'mfa-enrollment-metrics.json',
      'rbac-access-matrix.csv',
      'rbac-access-matrix.json',
      'webhook-secret-rotations.csv',
      'webhook-secret-rotations.json',
    ]);
    expect(bundleA.files[MANIFEST_FILENAME]).toBeDefined();

    // Validate RBAC matrix
    const rbac = JSON.parse(bundleA.files['rbac-access-matrix.json']) as RbacAccessMatrixArtifact;
    expect(rbac.totalUsers).toBe(3);
    expect(rbac.roleCounts).toEqual({ platform_admin: 1, secops: 1, user: 1 });
    expect(bundleA.files['rbac-access-matrix.csv']).toContain('alice@stellar-alerts.io');

    // Validate MFA adoption metrics
    const mfa = JSON.parse(
      bundleA.files['mfa-enrollment-metrics.json']
    ) as MfaEnrollmentArtifact;
    expect(mfa.totalUsers).toBe(3);
    expect(mfa.mfaEnabledUsers).toBe(2);
    expect(mfa.enrollmentRatePct).toBe(66.67);
    expect(mfa.usersWithRecoveryCodes).toBe(2);

    // Validate webhook secret rotations
    const rotations = JSON.parse(
      bundleA.files['webhook-secret-rotations.json']
    ) as WebhookSecretRotationsArtifact;
    expect(rotations.totalActiveWebhooks).toBe(1);
    expect(rotations.rotatedWebhookCount).toBe(1);
    expect(rotations.rotationEvents).toHaveLength(1);
    expect(rotations.rotationEvents[0].action).toBe('webhook.secret.rotated');

    // Validate audit hash-chain proof
    const chain = JSON.parse(bundleA.files['audit-hash-chain.json']) as AuditHashChainArtifact;
    expect(chain.entryCount).toBe(2);
    expect(chain.entries[1].previousHash).toBe(chain.entries[0].entryHash);
    expect(chain.rootHash).toBe(chain.entries[1].entryHash);
    expect(verifyAuditHashChain(chain).valid).toBe(true);

    // Offline verification passes
    const verification = verifyComplianceBundle(bundleA, {
      trustedPublicKeyPem: signingConfig.publicKeyPem,
    });
    expect(verification.valid).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(verification.checkedFiles).toBe(7);
  });

  it('detects tampering when a single byte of any artifact is altered', async () => {
    const signingConfig = generateEd25519SigningConfig('tamper-test-key');
    const service = new ComplianceEvidenceService({
      prismaClient: createMockDataSource(),
      signingConfig,
    });
    const bundle = await service.generateBundle(PERIOD);

    // Flip a single character inside rbac-access-matrix.csv
    const tampered = {
      manifest: bundle.manifest,
      files: {
        ...bundle.files,
        'rbac-access-matrix.csv': bundle.files['rbac-access-matrix.csv'].replace(
          'false',
          'true '
        ),
      },
    };

    const result = verifyComplianceBundle(tampered, {
      trustedPublicKeyPem: signingConfig.publicKeyPem,
    });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('SHA-256 digest mismatch'))).toBe(true);
  });

  it('detects tampering when the manifest signature or trusted public key does not match', async () => {
    const signingConfig = generateEd25519SigningConfig('key-a');
    const otherKey = generateEd25519SigningConfig('key-b');
    const service = new ComplianceEvidenceService({
      prismaClient: createMockDataSource(),
      signingConfig,
    });
    const bundle = await service.generateBundle(PERIOD);

    // Wrong trusted public key
    const wrongKeyResult = verifyComplianceBundle(bundle, {
      trustedPublicKeyPem: otherKey.publicKeyPem,
    });
    expect(wrongKeyResult.valid).toBe(false);
    expect(wrongKeyResult.errors.some((e) => e.includes('signature verification failed'))).toBe(
      true
    );

    // Altered signature bytes
    const badSig = Buffer.from(bundle.manifest.signature, 'base64');
    badSig[0] ^= 0xff;
    const alteredManifest = { ...bundle.manifest, signature: badSig.toString('base64') };
    const badSigResult = verifyComplianceBundle({
      manifest: alteredManifest,
      files: {
        ...bundle.files,
        [MANIFEST_FILENAME]: JSON.stringify(alteredManifest),
      },
    });
    expect(badSigResult.valid).toBe(false);
  });

  it('detects unlisted rogue files injected into the bundle', async () => {
    const signingConfig = generateEd25519SigningConfig('rogue-file-key');
    const service = new ComplianceEvidenceService({
      prismaClient: createMockDataSource(),
      signingConfig,
    });
    const bundle = await service.generateBundle(PERIOD);

    const injected = {
      manifest: bundle.manifest,
      files: {
        ...bundle.files,
        'rogue-file.txt': 'injected data',
      },
    };
    const result = verifyComplianceBundle(injected);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('Unlisted artifact files'))).toBe(true);
  });

  it('verifies bundles offline from both JSON files and unpacked directories via CLI helper', async () => {
    const signingConfig = generateEd25519SigningConfig('cli-verify-key');
    const service = new ComplianceEvidenceService({
      prismaClient: createMockDataSource(),
      signingConfig,
    });
    const bundle = await service.generateBundle(PERIOD);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'soc2-bundle-'));
    try {
      const jsonPath = path.join(tmpDir, 'bundle.json');
      const pubKeyPath = path.join(tmpDir, 'pub.pem');
      const unpackedDir = path.join(tmpDir, 'unpacked');
      fs.mkdirSync(unpackedDir);

      fs.writeFileSync(jsonPath, JSON.stringify(bundle), 'utf8');
      fs.writeFileSync(pubKeyPath, signingConfig.publicKeyPem, 'utf8');
      for (const [name, content] of Object.entries(bundle.files)) {
        fs.writeFileSync(path.join(unpackedDir, name), content, 'utf8');
      }

      // Valid JSON bundle
      expect(
        verifyComplianceBundlePath(jsonPath, { trustedPublicKeyPath: pubKeyPath }).valid
      ).toBe(true);

      // Valid unpacked directory
      expect(
        verifyComplianceBundlePath(unpackedDir, { trustedPublicKeyPath: pubKeyPath }).valid
      ).toBe(true);

      // Tamper one file inside unpacked directory
      fs.appendFileSync(path.join(unpackedDir, 'mfa-enrollment-metrics.csv'), 'extra,0,0,0\n');
      const tamperedRes = verifyComplianceBundlePath(unpackedDir, {
        trustedPublicKeyPath: pubKeyPath,
      });
      expect(tamperedRes.valid).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects invalid audit period where from > to', async () => {
    const service = new ComplianceEvidenceService({
      prismaClient: createMockDataSource(),
      signingConfig: generateEd25519SigningConfig(),
    });
    await expect(
      service.generateBundle({
        from: new Date('2026-06-01T00:00:00.000Z'),
        to: new Date('2026-01-01T00:00:00.000Z'),
      })
    ).rejects.toThrow('Audit period start date must be on or before end date.');
  });
});
