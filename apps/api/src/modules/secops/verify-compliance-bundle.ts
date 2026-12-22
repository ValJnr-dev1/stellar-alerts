import fs from 'node:fs';
import path from 'node:path';
import {
  BundleVerificationResult,
  ComplianceEvidenceBundle,
  ComplianceManifest,
  MANIFEST_FILENAME,
  verifyComplianceBundle,
} from './compliance-evidence.service';

/**
 * Loads a compliance evidence bundle from either a single JSON file or an
 * unpacked directory containing `MANIFEST.json` and its artifact files, then
 * performs full offline cryptographic verification.
 */
export function verifyComplianceBundlePath(
  targetPath: string,
  options?: { trustedPublicKeyPath?: string; trustedPublicKeyPem?: string }
): BundleVerificationResult {
  const resolved = path.resolve(targetPath);
  const stat = fs.statSync(resolved);

  let trustedPublicKeyPem = options?.trustedPublicKeyPem;
  if (!trustedPublicKeyPem && options?.trustedPublicKeyPath) {
    trustedPublicKeyPem = fs.readFileSync(path.resolve(options.trustedPublicKeyPath), 'utf8');
  }

  if (stat.isFile()) {
    const raw = fs.readFileSync(resolved, 'utf8');
    const bundle = JSON.parse(raw) as ComplianceEvidenceBundle;
    return verifyComplianceBundle(bundle, { trustedPublicKeyPem });
  }

  if (stat.isDirectory()) {
    const manifestPath = path.join(resolved, MANIFEST_FILENAME);
    if (!fs.existsSync(manifestPath)) {
      return {
        valid: false,
        bundleId: null,
        signingKeyId: null,
        checkedFiles: 0,
        errors: [`${MANIFEST_FILENAME} not found in directory ${resolved}`],
        checks: [
          {
            name: 'manifest.exists',
            passed: false,
            detail: `${MANIFEST_FILENAME} missing`,
          },
        ],
      };
    }

    const manifestRaw = fs.readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestRaw) as ComplianceManifest;
    const files: Record<string, string> = {};

    for (const entry of fs.readdirSync(resolved)) {
      const full = path.join(resolved, entry);
      if (fs.statSync(full).isFile()) {
        files[entry] = fs.readFileSync(full, 'utf8');
      }
    }

    return verifyComplianceBundle({ manifest, files }, { trustedPublicKeyPem });
  }

  return {
    valid: false,
    bundleId: null,
    signingKeyId: null,
    checkedFiles: 0,
    errors: [`Unsupported path type: ${resolved}`],
    checks: [],
  };
}

function runCli(argv: string[]): number {
  const args = argv.slice(2);
  let target: string | undefined;
  let publicKeyPath: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--public-key' && args[i + 1]) {
      publicKeyPath = args[i + 1];
      i += 1;
    } else if (!args[i].startsWith('--') && !target) {
      target = args[i];
    }
  }

  if (!target) {
    process.stderr.write(
      'Usage: tsx verify-compliance-bundle.ts <bundle.json|bundle-dir> [--public-key <pub.pem>]\n'
    );
    return 2;
  }

  const result = verifyComplianceBundlePath(target, { trustedPublicKeyPath: publicKeyPath });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.valid ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = runCli(process.argv);
}
