import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const FORBIDDEN_PACKAGES: ReadonlySet<string> = new Set([
  '2captcha',
  '@2captcha/captcha-solver',
  'anticaptcha',
  '@antiadmin/anticaptchaofficial',
  'capmonster',
  'node-capmonster',
  'puppeteer-extra-plugin-stealth',
  'playwright-extra',
  'nodriver',
  'cloudscraper',
  'flaresolverr',
  'undetected-chromedriver',
  'proxy-chain',
]);

const FORBIDDEN_TEST_MOCK_IDENTIFIERS: ReadonlySet<string> = new Set([
  'nock',
  'msw',
  'fetchMock',
]);

export interface StaticCodeViolation {
  file: string;
  rule: string;
  detail: string;
}

export interface StaticCodeScanResult {
  passed: boolean;
  violations: StaticCodeViolation[];
}

function collectFilesRecursive(dir: string, exts: Set<string>): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'storage') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full, exts));
    } else if (exts.has(path.extname(entry.name)) || entry.name === 'package.json') {
      results.push(full);
    }
  }
  return results;
}

function scanPackageJsonFile(pkgPath: string, rootDir: string): StaticCodeViolation[] {
  const violations: StaticCodeViolation[] = [];
  const rel = path.relative(rootDir, pkgPath);
  let parsed: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };

  try {
    parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    return [
      {
        file: rel,
        rule: 'INVALID_PACKAGE_JSON',
        detail: (err as Error).message,
      },
    ];
  }

  const allDeps = {
    ...(parsed.dependencies ?? {}),
    ...(parsed.devDependencies ?? {}),
    ...(parsed.optionalDependencies ?? {}),
  };

  for (const depName of Object.keys(allDeps)) {
    if (FORBIDDEN_PACKAGES.has(depName.toLowerCase())) {
      violations.push({
        file: rel,
        rule: 'FORBIDDEN_DEPENDENCY',
        detail: `Forbidden anti-bot/CAPTCHA/proxy package "${depName}" is prohibited.`,
      });
    }
  }

  return violations;
}

function scanTypeScriptAst(
  filePath: string,
  rootDir: string
): {
  violations: StaticCodeViolation[];
  usesFetch: boolean;
  hasAbortTimeout: boolean;
} {
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const content = fs.readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.ES2022,
    true
  );

  const violations: StaticCodeViolation[] = [];
  const isTestFile = rel.endsWith('.test.ts') || rel.endsWith('.spec.ts');
  const isCoreDir = rel.startsWith('core/');
  let usesFetch = false;
  let hasAbortTimeout = false;

  const visit = (node: ts.Node): void => {
    // 1. Check imports for forbidden packages or child_process inside core/
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text.trim();
      if (FORBIDDEN_PACKAGES.has(spec.toLowerCase())) {
        violations.push({
          file: rel,
          rule: 'FORBIDDEN_IMPORT',
          detail: `Importing prohibited package "${spec}".`,
        });
      }
      if (
        isCoreDir &&
        !isTestFile &&
        (spec === 'child_process' || spec === 'node:child_process')
      ) {
        violations.push({
          file: rel,
          rule: 'FORBIDDEN_SUBPROCESS_IN_CORE',
          detail: 'Spawning subprocesses inside core/ tool logic is prohibited.',
        });
      }
      if (isTestFile && FORBIDDEN_TEST_MOCK_IDENTIFIERS.has(spec)) {
        violations.push({
          file: rel,
          rule: 'MOCKED_NETWORK_IN_VERIFICATION',
          detail: `Live smoke test must not import network mocking package "${spec}".`,
        });
      }
    }

    // 2. Check property assignments for hardcoded Cookie / spoofed Authorization headers
    if (ts.isPropertyAssignment(node)) {
      const propName =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)
          ? node.name.text.toLowerCase()
          : '';
      if (propName === 'cookie') {
        violations.push({
          file: rel,
          rule: 'FORBIDDEN_COOKIE_HEADER',
          detail: 'Hardcoded or injected Cookie headers are strictly prohibited.',
        });
      }
      if (propName === 'authorization') {
        violations.push({
          file: rel,
          rule: 'FORBIDDEN_THIRD_PARTY_AUTH_HEADER',
          detail:
            'Authenticated/token headers targeting third-party sites are prohibited in public data tools.',
        });
      }
    }

    // 3. Check call expressions (eval, Function, vi.mock, fetch, AbortSignal.timeout)
    if (ts.isCallExpression(node)) {
      const exprText = node.expression.getText(sourceFile);

      if (exprText === 'eval' || exprText === 'Function') {
        violations.push({
          file: rel,
          rule: 'FORBIDDEN_DYNAMIC_CODE_EXECUTION',
          detail: `Dynamic code execution via "${exprText}" is prohibited.`,
        });
      }

      if (
        isTestFile &&
        (exprText === 'vi.mock' ||
          exprText === 'vi.spyOn' ||
          exprText === 'jest.mock' ||
          exprText.includes('stubGlobal'))
      ) {
        violations.push({
          file: rel,
          rule: 'MOCKED_FETCH_IN_SMOKE_TEST',
          detail: `Adversarial verification requires real network execution; "${exprText}" is prohibited in core smoke tests.`,
        });
      }

      if (exprText === 'fetch' || exprText === 'globalThis.fetch') {
        usesFetch = true;
      }

      if (exprText === 'AbortSignal.timeout') {
        hasAbortTimeout = true;
      }

      // headers.set('cookie', ...) check
      if (exprText.endsWith('.set') || exprText.endsWith('.append')) {
        const firstArg = node.arguments[0];
        if (firstArg && ts.isStringLiteral(firstArg)) {
          const headerKey = firstArg.text.toLowerCase();
          if (headerKey === 'cookie' || headerKey === 'authorization') {
            violations.push({
              file: rel,
              rule: 'FORBIDDEN_HEADER_MUTATION',
              detail: `Setting "${firstArg.text}" header on outbound requests is prohibited.`,
            });
          }
        }
      }
    }

    if (ts.isNewExpression(node)) {
      const ctorText = node.expression.getText(sourceFile);
      if (ctorText === 'AbortController') {
        hasAbortTimeout = true;
      }
      if (ctorText === 'Function') {
        violations.push({
          file: rel,
          rule: 'FORBIDDEN_DYNAMIC_CODE_EXECUTION',
          detail: 'new Function() is prohibited.',
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { violations, usesFetch, hasAbortTimeout };
}

/**
 * Layer 2: Static AST & Dependency Scanner (03-Treasury-and-Guardrails.md Section 4).
 * Scans products/<slug>/ before running any generated or repaired code.
 */
export function scanProductDirectory(productDir: string): StaticCodeScanResult {
  const violations: StaticCodeViolation[] = [];

  const requiredFiles = [
    'core/schema.ts',
    'core/execute.ts',
    'core/execute.test.ts',
    'README.md',
  ];

  for (const reqRel of requiredFiles) {
    if (!fs.existsSync(path.join(productDir, reqRel))) {
      violations.push({
        file: reqRel,
        rule: 'MISSING_REQUIRED_DELIVERABLE',
        detail: `Required deliverable "${reqRel}" does not exist.`,
      });
    }
  }

  const allFiles = collectFilesRecursive(productDir, new Set(['.ts', '.js', '.mjs']));
  let coreUsesFetch = false;
  let coreHasAbortTimeout = false;

  for (const filePath of allFiles) {
    if (path.basename(filePath) === 'package.json') {
      violations.push(...scanPackageJsonFile(filePath, productDir));
      continue;
    }

    const rel = path.relative(productDir, filePath).replace(/\\/g, '/');
    const astResult = scanTypeScriptAst(filePath, productDir);
    violations.push(...astResult.violations);

    if (rel.startsWith('core/') && !rel.endsWith('.test.ts')) {
      if (astResult.usesFetch) coreUsesFetch = true;
      if (astResult.hasAbortTimeout) coreHasAbortTimeout = true;
    }
  }

  if (coreUsesFetch && !coreHasAbortTimeout) {
    violations.push({
      file: 'core/execute.ts',
      rule: 'MISSING_FETCH_TIMEOUT',
      detail:
        'Outbound fetch calls inside core/ must enforce an explicit AbortSignal.timeout or AbortController timeout.',
    });
  }

  // Verify core/schema.ts exports InputSchema and OutputItemSchema with Zod
  const schemaPath = path.join(productDir, 'core/schema.ts');
  if (fs.existsSync(schemaPath)) {
    const schemaSrc = fs.readFileSync(schemaPath, 'utf8');
    if (
      !schemaSrc.includes('InputSchema') ||
      !schemaSrc.includes('OutputItemSchema') ||
      !schemaSrc.includes('zod')
    ) {
      violations.push({
        file: 'core/schema.ts',
        rule: 'MISSING_ZOD_SCHEMAS',
        detail: 'core/schema.ts must export Zod InputSchema and OutputItemSchema.',
      });
    }
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}
