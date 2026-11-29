import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  RegistryProductMeta,
  generateEdgeGatewayRegistry,
  runPublisherAgent,
} from '@gold/factory-engine';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

async function main(): Promise<void> {
  const productsRoot = path.join(REPO_ROOT, 'products');
  const items: Array<RegistryProductMeta & { apifyEventPriceUsd: number }> = [];

  for (const entry of fs.readdirSync(productsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const schemaFile = path.join(productsRoot, entry.name, 'core/schema.ts');
    if (!fs.existsSync(schemaFile)) continue;

    const mod = (await import(pathToFileURL(schemaFile).href)) as {
      PricingMetadata?: {
        slug?: string;
        title?: string;
        description?: string;
        apifyEventPriceUsd?: number;
        x402CallPriceUsdc?: number;
      };
    };

    items.push({
      productId:
        entry.name === 'rdap-ssl-security-auditor'
          ? '01JPROD0000000000000000000'
          : `prod-${entry.name}`,
      slug: entry.name,
      title: mod.PricingMetadata?.title ?? entry.name,
      description: mod.PricingMetadata?.description ?? `${entry.name} API`,
      priceUsdc: mod.PricingMetadata?.x402CallPriceUsdc ?? 0.005,
      apifyEventPriceUsd: mod.PricingMetadata?.apifyEventPriceUsd ?? 0.004,
    });
  }

  const registryPath = generateEdgeGatewayRegistry(REPO_ROOT, items);
  for (const product of items) {
    const out = await runPublisherAgent({
      repoRoot: REPO_ROOT,
      product,
      allLiveProducts: items,
      edgeGatewayBaseUrl: process.env.EDGE_GATEWAY_BASE_URL,
      apifyToken: process.env.APIFY_TOKEN,
    });
    console.log(`[generate-registry] Published ${product.slug}:`, JSON.stringify(out));
  }

  console.log(
    `[generate-registry] Synced ${items.length} product(s) -> ${path.relative(REPO_ROOT, registryPath)} and catalog/`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
