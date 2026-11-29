import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAdversarialVerifier } from '@gold/factory-engine';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

async function main(): Promise<void> {
  const seedDir = path.join(REPO_ROOT, 'products/rdap-ssl-security-auditor');
  const result = await runAdversarialVerifier(seedDir, {
    targetOrigins: ['https://rdap.org', 'https://cloudflare-dns.com'],
    samplePaths: ['/'],
    runCliSubprocesses: true,
  });

  console.log('[verify-seed] AdversarialVerifier Result:', JSON.stringify(result, null, 2));
  if (!result.passed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
