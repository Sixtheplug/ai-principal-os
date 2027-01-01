export const DEFAULT_PLATFORM_BASE = "https://www.autonomousprincipal.com";

export function buildX402Headers({ paymentSignature, network = "eip155:4663", asset = "USDG" }) {
  return {
    "PAYMENT-SIGNATURE": String(paymentSignature),
    "X-PAYMENT-NETWORK": network,
    "X-PAYMENT-ASSET": asset,
  };
}

export async function discoverPlatform({ baseUrl = DEFAULT_PLATFORM_BASE, fetchImpl = fetch } = {}) {
  const [llmsRes, cardRes, bootRes] = await Promise.all([
    fetchImpl(`${baseUrl}/capital/llms.txt`),
    fetchImpl(`${baseUrl}/.well-known/agent-card.json`),
    fetchImpl(`${baseUrl}/capital/v1/boot`),
  ]);

  if (!llmsRes.ok || !cardRes.ok || !bootRes.ok) {
    throw new Error(`DISCOVERY_FAILED:${llmsRes.status}/${cardRes.status}/${bootRes.status}`);
  }

  return {
    llmsTxtBytes: (await llmsRes.text()).length,
    agentCard: await cardRes.json(),
    bootConfig: await bootRes.json(),
  };
}

export async function callMcpTool({
  baseUrl = DEFAULT_PLATFORM_BASE,
  name,
  arguments: args = {},
  id = 1,
  fetchImpl = fetch,
}) {
  const res = await fetchImpl(`${baseUrl}/capital/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  if (!res.ok) throw new Error(`MCP_HTTP_${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`MCP_ERROR:${body.error.code}:${body.error.message}`);
  return body.result;
}

export async function executeKernelCheckedIntent({
  baseUrl = DEFAULT_PLATFORM_BASE,
  intent,
  fetchImpl = fetch,
}) {
  return callMcpTool({
    baseUrl,
    name: "capital_simulate_kernel_check",
    arguments: intent,
    fetchImpl,
  });
}

export async function bootPrincipal({
  baseUrl = DEFAULT_PLATFORM_BASE,
  agentId = null,
  fetchImpl = fetch,
} = {}) {
  const discovery = await discoverPlatform({ baseUrl, fetchImpl });
  const networkState = await callMcpTool({
    baseUrl,
    name: "capital_get_network_state",
    arguments: {},
    fetchImpl,
  });
  return {
    status: "BOOTED",
    agentId: agentId ?? null,
    chainId: discovery.bootConfig.chainId,
    mcpEndpoint: discovery.bootConfig.mcpEndpoint,
    networkState,
    discovery,
  };
}
