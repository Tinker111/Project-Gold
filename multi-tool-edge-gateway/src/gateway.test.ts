import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TOOL_REGISTRY } from './generated-registry.js';
import { EdgeGatewayBindings, buildEdgeGatewayApp } from './index.js';

const COLD_VAULT = '0x1111111111111111111111111111111111111111';
const PAYER_ADDR = '0x9999999999999999999999999999999999999999';

function createTestFacilitator(): {
  client: FacilitatorClient;
  stats: { verifyCalls: number; settleCalls: number };
} {
  const stats = { verifyCalls: 0, settleCalls: 0 };
  const client: FacilitatorClient = {
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }],
      extensions: [],
      signers: {},
    }),
    verify: async () => {
      stats.verifyCalls++;
      return { isValid: true, payer: PAYER_ADDR };
    },
    settle: async (_payload, requirements) => {
      stats.settleCalls++;
      return {
        success: true,
        transaction: '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
        network: requirements.network,
        payer: PAYER_ADDR,
      };
    },
  };
  return { client, stats };
}

describe('project-gold-edge-gateway — x402 Base USDC + Streamable HTTP MCP + Timeout Guard', () => {
  const env: EdgeGatewayBindings = {
    BASE_PAYOUT_ADDRESS: COLD_VAULT,
    FACILITATOR_URL: 'https://x402.org/facilitator',
  };

  it('serves /.well-known/agent.json and /catalog.json with canonical Base USDC', async () => {
    const { client } = createTestFacilitator();
    const app = buildEdgeGatewayApp(env, undefined, { facilitatorClient: client });

    const agentRes = await app.request('https://edge.example.com/.well-known/agent.json');
    expect(agentRes.status).toBe(200);
    const agentJson = (await agentRes.json()) as {
      payments: { network: string; asset: string; pay_to: string };
    };
    expect(agentJson.payments.network).toBe('eip155:8453');
    expect(agentJson.payments.asset).toBe('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
    expect(agentJson.payments.pay_to).toBe(COLD_VAULT);

    const catRes = await app.request('https://edge.example.com/catalog.json');
    expect(catRes.status).toBe(200);
    const catJson = (await catRes.json()) as {
      tools: Array<{ slug: string; priceUsdc: number }>;
    };
    expect(catJson.tools.some((t) => t.slug === 'rdap-ssl-security-auditor')).toBe(true);
  });

  it('challenges unpaid POST /run with HTTP 402 and settles live execution with PAYMENT-RESPONSE', async () => {
    const { client, stats } = createTestFacilitator();
    const app = buildEdgeGatewayApp(env, undefined, { facilitatorClient: client });

    // 1. Unpaid request -> 402 Payment Required
    const unpaidRes = await app.request(
      'https://edge.example.com/tools/rdap-ssl-security-auditor/run',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domains: ['example.com'] }),
      }
    );
    expect(unpaidRes.status).toBe(402);

    const reqHeader = unpaidRes.headers.get('payment-required');
    expect(reqHeader).toBeTruthy();
    const decodedReq = decodePaymentRequiredHeader(reqHeader!);
    const acceptedOption = decodedReq.accepts[0]!;
    expect(acceptedOption.network).toBe('eip155:8453');
    expect(acceptedOption.payTo).toBe(COLD_VAULT);
    expect(acceptedOption.amount).toBe('5000'); // $0.005 USDC = 5000 atomic units (6 decimals)

    // 2. Retry with signed EIP-3009 x402 PAYMENT-SIGNATURE header -> live execution + settlement
    const sigHeader = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: decodedReq.resource,
      accepted: acceptedOption,
      payload: {
        signature: '0x1234',
        authorization: {
          from: PAYER_ADDR,
          to: COLD_VAULT,
          value: '5000',
          validAfter: '0',
          validBefore: '9999999999',
          nonce: '0x01',
        },
      },
    });

    const paidRes = await app.request(
      'https://edge.example.com/tools/rdap-ssl-security-auditor/run',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'PAYMENT-SIGNATURE': sigHeader,
        },
        body: JSON.stringify({ domains: ['example.com'], checkSecurityTxt: false }),
      }
    );

    expect(paidRes.status).toBe(200);
    expect(stats.verifyCalls).toBe(1);
    expect(stats.settleCalls).toBe(1);

    const paymentRespHeader = paidRes.headers.get('payment-response');
    expect(paymentRespHeader).toBeTruthy();
    const settleReceipt = decodePaymentResponseHeader(paymentRespHeader!);
    expect(settleReceipt.success).toBe(true);

    const json = (await paidRes.json()) as {
      ok: boolean;
      count: number;
      data: Array<{ domain: string }>;
    };
    expect(json.ok).toBe(true);
    expect(json.count).toBe(1);
    expect(json.data[0]?.domain).toBe('example.com');
  }, 15_000);

  it('enforces 8-second pre-settlement timeout guard (returns 503 Retry-After: 30 with ZERO settlement)', async () => {
    const { client, stats } = createTestFacilitator();
    const slowRegistry = {
      ...TOOL_REGISTRY,
      'slow-tool': {
        productId: '01JSLOW0000000000000000000',
        slug: 'slow-tool',
        title: 'Slow Tool',
        description: 'Simulated slow upstream',
        priceUsdc: 0.005,
        inputSchema: z.object({}),
        outputItemSchema: z.object({}),
        execute: async () => {
          await new Promise((r) => setTimeout(r, 250));
          return [{ ok: true }];
        },
      },
    };

    const app = buildEdgeGatewayApp(env, undefined, {
      registry: slowRegistry,
      facilitatorClient: client,
      timeoutMs: 50,
    });

    // Get 402 requirements first
    const r402 = await app.request('https://edge.example.com/tools/slow-tool/run', {
      method: 'POST',
      body: '{}',
    });
    const decoded = decodePaymentRequiredHeader(r402.headers.get('payment-required')!);
    const sigHeader = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: decoded.resource,
      accepted: decoded.accepts[0]!,
      payload: { signature: '0xdeadbeef' },
    });

    const timedOutRes = await app.request('https://edge.example.com/tools/slow-tool/run', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'PAYMENT-SIGNATURE': sigHeader,
      },
      body: '{}',
    });

    expect(timedOutRes.status).toBe(503);
    expect(timedOutRes.headers.get('retry-after')).toBe('30');
    expect(stats.verifyCalls).toBe(1);
    expect(stats.settleCalls).toBe(0); // Buyer MUST NEVER be charged on upstream timeout!
  });

  it('serves Streamable HTTP MCP with free initialize/tools/list and x402-gated tools/call', async () => {
    const { client, stats } = createTestFacilitator();
    const app = buildEdgeGatewayApp(env, undefined, { facilitatorClient: client });
    const mcpUrl = 'https://edge.example.com/tools/rdap-ssl-security-auditor/mcp';

    // 1. Free MCP initialize
    const initRes = await app.request(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(initRes.status).toBe(200);

    // 2. Free MCP tools/list
    const listRes = await app.request(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
    };
    expect(listJson.result.tools[0]?.name).toBe('rdap-ssl-security-auditor');

    // 3. Unpaid MCP tools/call -> 402 Payment Required
    const callBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'rdap-ssl-security-auditor',
        arguments: { domains: ['example.com'], checkSecurityTxt: false },
      },
    });
    const unpaidCall = await app.request(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: callBody,
    });
    expect(unpaidCall.status).toBe(402);

    // 4. Paid MCP tools/call -> 200 OK CallToolResult + settlement
    const decoded = decodePaymentRequiredHeader(
      unpaidCall.headers.get('payment-required')!
    );
    const sigHeader = encodePaymentSignatureHeader({
      x402Version: 2,
      resource: decoded.resource,
      accepted: decoded.accepts[0]!,
      payload: { signature: '0xabcd' },
    });

    const paidCall = await app.request(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'PAYMENT-SIGNATURE': sigHeader,
      },
      body: callBody,
    });
    expect(paidCall.status).toBe(200);
    expect(stats.settleCalls).toBe(1);
    const callJson = (await paidCall.json()) as {
      result: { isError: boolean; structuredContent: { count: number } };
    };
    expect(callJson.result.isError).toBe(false);
    expect(callJson.result.structuredContent.count).toBe(1);
  }, 15_000);
});
