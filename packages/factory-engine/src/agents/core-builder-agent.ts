import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  CallBoundedLLMOptions,
  QuotaStateMap,
  callBoundedLLM,
} from '../llm/free-router.js';
import { CORE_BUILDER_SYSTEM_PROMPT } from '../prompts.js';
import { Archetype } from '../types.js';

export const MAX_BUILDER_LLM_TURNS = 6;

export interface BuildSpec {
  opportunityId: string;
  slug: string;
  title: string;
  description: string;
  archetype: Archetype;
  targetOrigins: string[];
  apifyEventPriceUsd: number;
  x402PriceUsdc: number;
}

const BuilderGeneratedFilesSchema = z.object({
  'core/schema.ts': z.string().min(40),
  'core/execute.ts': z.string().min(60),
  'core/execute.test.ts': z.string().min(40),
  'README.md': z.string().min(80),
});

/**
 * Enforces strict filesystem sandboxing: CoreBuilderAgent can ONLY write inside `products/<slug>/`.
 */
export function resolveSafeProductPath(
  repoRoot: string,
  slug: string,
  relativeTarget: string
): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new Error(`INVALID_PRODUCT_SLUG: "${slug}"`);
  }
  const productRoot = path.resolve(repoRoot, 'products', slug);
  const resolvedTarget = path.resolve(productRoot, relativeTarget);
  if (
    resolvedTarget !== productRoot &&
    !resolvedTarget.startsWith(`${productRoot}${path.sep}`)
  ) {
    throw new Error(
      `SANDBOX_ESCAPE_BLOCKED: Attempted to write outside products/${slug}/ -> ${relativeTarget}`
    );
  }
  return resolvedTarget;
}

/**
 * Generates deterministic Apify PPE Actor wrapper & package manifests around `core/`.
 */
export function writeStandardProductScaffolding(
  repoRoot: string,
  spec: BuildSpec
): void {
  const write = (relPath: string, content: string): void => {
    const abs = resolveSafeProductPath(repoRoot, spec.slug, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  };

  write(
    'package.json',
    JSON.stringify(
      {
        name: `@gold/${spec.slug}`,
        version: '0.1.0',
        private: true,
        type: 'module',
        exports: {
          './schema': './core/schema.ts',
          './execute': './core/execute.ts',
        },
        scripts: {
          typecheck: 'tsc --noEmit',
          test: 'vitest run',
        },
        dependencies: {
          cheerio: '^1.0.0',
          zod: '^3.24.2',
        },
        devDependencies: {
          '@types/node': '^22.10.0',
          typescript: '^5.7.2',
          vitest: '^3.0.5',
        },
      },
      null,
      2
    ) + '\n'
  );

  write(
    'tsconfig.json',
    JSON.stringify(
      {
        extends: '../../tsconfig.base.json',
        compilerOptions: {
          outDir: './dist',
          rootDir: './core',
          types: ['node'],
        },
        include: ['core/**/*.ts'],
      },
      null,
      2
    ) + '\n'
  );

  // Apify Actor metadata & PPE schema (02-Dual-Channel-Monetization.md Section 3)
  write(
    'apify-actor/.actor/actor.json',
    JSON.stringify(
      {
        actorSpecification: 1,
        name: spec.slug,
        title: spec.title,
        description: spec.description,
        version: '0.1',
        buildTag: 'latest',
        dockerfile: '../Dockerfile',
        readme: '../../README.md',
        input: './input_schema.json',
        usesStandbyMode: false,
      },
      null,
      2
    ) + '\n'
  );

  write(
    'apify-actor/.actor/input_schema.json',
    JSON.stringify(
      {
        title: `${spec.title} Input`,
        type: 'object',
        schemaVersion: 1,
        properties: {},
        additionalProperties: true,
      },
      null,
      2
    ) + '\n'
  );

  write(
    'apify-actor/.actor/pay_per_event.json',
    JSON.stringify(
      {
        'actor-start': {
          eventTitle: 'Actor start',
          eventDescription: 'Flat initialization fee per run.',
          eventPriceUsd: 0.005,
        },
        'result-delivered': {
          eventTitle: 'Valid structured record delivered',
          eventDescription:
            'Charged per validated output record written to the dataset (first 2 records per run are free).',
          eventPriceUsd: spec.apifyEventPriceUsd,
        },
      },
      null,
      2
    ) + '\n'
  );

  write(
    'apify-actor/Dockerfile',
    [
      'FROM apify/actor-node:22',
      'WORKDIR /usr/src/app',
      'COPY package.json ./',
      'RUN npm install --omit=dev --no-audit --no-fund',
      'COPY . ./',
      'CMD ["npx", "tsx", "src/main.ts"]',
      '',
    ].join('\n')
  );

  write(
    'apify-actor/package.json',
    JSON.stringify(
      {
        name: `@gold/${spec.slug}-actor`,
        version: '0.1.0',
        private: true,
        type: 'module',
        scripts: {
          typecheck: 'tsc --noEmit',
          test: 'vitest run',
          start: 'tsx src/main.ts',
        },
        dependencies: {
          [`@gold/${spec.slug}`]: 'workspace:*',
          apify: '^3.3.2',
          zod: '^3.24.2',
        },
        devDependencies: {
          '@types/node': '^22.10.0',
          tsx: '^4.19.2',
          typescript: '^5.7.2',
          vitest: '^3.0.5',
        },
      },
      null,
      2
    ) + '\n'
  );

  write(
    'apify-actor/tsconfig.json',
    JSON.stringify(
      {
        extends: '../../../tsconfig.base.json',
        compilerOptions: {
          outDir: './dist',
          types: ['node'],
        },
        include: ['src/**/*.ts'],
      },
      null,
      2
    ) + '\n'
  );

  write(
    'apify-actor/src/main.ts',
    [
      `import { Actor } from 'apify';`,
      `import { InputSchema, OutputItemSchema } from '../../core/schema.js';`,
      `import { executeCore } from '../../core/execute.js';`,
      ``,
      `export const FREE_ITEMS_PER_RUN = 2;`,
      ``,
      `export async function runActorMain(): Promise<void> {`,
      `  await Actor.init();`,
      `  try {`,
      `    const rawInput = await Actor.getInput();`,
      `    const input = InputSchema.parse(rawInput ?? {});`,
      `    const items = await executeCore(input);`,
      ``,
      `    let billedCount = 0;`,
      `    for (let i = 0; i < items.length; i++) {`,
      `      const validated = OutputItemSchema.parse(items[i]);`,
      `      await Actor.pushData(validated);`,
      ``,
      `      // First 2 valid records in every run are FREE for frictionless Store testing`,
      `      if (i >= FREE_ITEMS_PER_RUN) {`,
      `        const chargeResult = await Actor.charge({ eventName: 'result-delivered', count: 1 });`,
      `        if (chargeResult?.eventChargeLimitReached) break;`,
      `        billedCount++;`,
      `      }`,
      `    }`,
      ``,
      `    await Actor.setStatusMessage(\`Delivered \${items.length} validated records (\${billedCount} billed).\`);`,
      `  } catch (err) {`,
      `    await Actor.fail(\`Execution failed without billing result events: \${(err as Error).message}\`);`,
      `  } finally {`,
      `    await Actor.exit();`,
      `  }`,
      `}`,
      ``,
      `if (process.env.VITEST !== 'true') {`,
      `  void runActorMain();`,
      `}`,
      ``,
    ].join('\n')
  );
}

function parseBuilderJsonObject(raw: string): Record<string, string> {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1]!.trim() : raw.trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('NO_JSON_OBJECT_IN_BUILDER_OUTPUT');
  }
  return BuilderGeneratedFilesSchema.parse(JSON.parse(body.slice(start, end + 1)));
}

export interface CoreBuilderOptions extends CallBoundedLLMOptions {
  verifierFeedbackCallback?: (productDir: string) => Promise<{
    passed: boolean;
    errorSummary?: string;
  }>;
}

/**
 * 3. CoreBuilderAgent (01-Zero-Cost-Architecture.md Section 5):
 * Implements approved specification strictly inside `products/<slug>/`.
 * Hard cap: Max 6 coding-tier LLM turns.
 */
export async function runCoreBuilderAgent(
  repoRoot: string,
  spec: BuildSpec,
  quotaState: QuotaStateMap,
  options: CoreBuilderOptions = {}
): Promise<{ productDir: string; turnsUsed: number }> {
  const productDir = resolveSafeProductPath(repoRoot, spec.slug, '.');
  writeStandardProductScaffolding(repoRoot, spec);

  let turnsUsed = 0;
  let feedback = '';

  while (turnsUsed < MAX_BUILDER_LLM_TURNS) {
    turnsUsed++;
    const response = await callBoundedLLM(
      'coding',
      [
        { role: 'system', content: CORE_BUILDER_SYSTEM_PROMPT },
        {
          role: 'user',
          content: JSON.stringify(
            {
              slug: spec.slug,
              title: spec.title,
              description: spec.description,
              archetype: spec.archetype,
              targetOrigins: spec.targetOrigins,
              apifyEventPriceUsd: spec.apifyEventPriceUsd,
              x402PriceUsdc: spec.x402PriceUsdc,
              previousErrorFeedback: feedback || undefined,
            },
            null,
            2
          ),
        },
      ],
      quotaState,
      options
    );

    let files: Record<string, string>;
    try {
      files = parseBuilderJsonObject(response.content);
    } catch (err) {
      feedback = `Output JSON parse error: ${(err as Error).message}`;
      continue;
    }

    for (const [relFile, code] of Object.entries(files)) {
      const safeTarget = resolveSafeProductPath(repoRoot, spec.slug, relFile);
      fs.mkdirSync(path.dirname(safeTarget), { recursive: true });
      fs.writeFileSync(safeTarget, code, 'utf8');
    }

    if (!options.verifierFeedbackCallback) {
      return { productDir, turnsUsed };
    }

    const check = await options.verifierFeedbackCallback(productDir);
    if (check.passed) {
      return { productDir, turnsUsed };
    }

    feedback = check.errorSummary ?? 'Verification failed; fix compilation/schema/live smoke issues.';
  }

  throw new Error(
    `CORE_BUILDER_MAX_TURNS_EXCEEDED: Failed to pass AdversarialVerifier within ${MAX_BUILDER_LLM_TURNS} turns. Last error: ${feedback}`
  );
}
