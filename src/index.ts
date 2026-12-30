/**
 * Entrypoint: an Express app serving the MCP endpoint plus the OAuth 2.1
 * authorization-server endpoints the Claude connector flow needs.
 *
 *   POST /mcp                                   the MCP endpoint (bearer-protected)
 *   /.well-known/oauth-protected-resource       RFC 9728 discovery
 *   /.well-known/oauth-authorization-server     RFC 8414 discovery
 *   /authorize /token /register /revoke         OAuth endpoints (from the SDK)
 *   GET /healthz                                liveness, unauthenticated
 */

import express from 'express';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { loadConfig } from './config.js';
import { DiaryBatch } from './kt/batch.js';
import { KtClient } from './kt/client.js';
import { registerTools } from './mcp/tools.js';
import { MCP_SCOPE, SingleUserOAuthProvider } from './auth/provider.js';

const config = loadConfig();
const mcpEndpoint = new URL('/mcp', config.publicUrl);

const kt = new KtClient({ email: config.ktEmail, password: config.ktPassword });
const batch = new DiaryBatch(kt, join(config.stateDir, 'diary-batch-state.json'));
const provider = new SingleUserOAuthProvider(config.mcpAuthPassword, join(config.stateDir, 'oauth-state.json'));

const app = express();
app.disable('x-powered-by');
// Trust exactly one hop — our own nginx — and no further. `true` would trust
// any X-Forwarded-For the caller sends, letting an attacker mint a fresh
// rate-limit bucket per request and defeat brute-force protection on
// /authorize. nginx overwrites that header with Cloudflare's verified client
// IP, so this resolves to the real caller.
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));

/**
 * The MCP spec requires Origin validation to defend against DNS rebinding.
 * Browsers set Origin; Claude's server-side fetches do not, so only reject an
 * Origin that is present and foreign.
 */
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (origin !== undefined && origin !== config.publicUrl.origin) {
    res.status(403).json({ jsonrpc: '2.0', error: { code: -32600, message: 'Forbidden origin' } });
    return;
  }
  next();
});

app.get('/healthz', (_req, res) => {
  res.json({ status: 'ok', endpoint: mcpEndpoint.href });
});

// OAuth authorization-server + protected-resource metadata and endpoints.
// Must be mounted at the application root.
app.use(
  mcpAuthRouter({
    provider,
    issuerUrl: config.publicUrl,
    resourceServerUrl: mcpEndpoint,
    resourceName: 'CalTrack food logging',
    scopesSupported: [MCP_SCOPE],
  }),
);

const requireAuth = requireBearerAuth({
  verifier: provider,
  requiredScopes: [MCP_SCOPE],
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpEndpoint),
});

/**
 * One MCP server and transport per request.
 *
 * The 2026-07-28 revision of Streamable HTTP removed protocol-level sessions,
 * so each POST is self-contained — statelessness is the intended shape here,
 * and it means a redeploy can never strand a half-open session.
 */
app.post('/mcp', requireAuth, async (req, res) => {
  const server = new McpServer(
    { name: 'kaloricketabulky', version: '1.2.0' },
    {
      instructions: [
        'Manage the user’s Kalorické tabuľky diary and saved recipes. Distinguish requests to calculate, save recipes, and log eaten food; only write when authorized.',
        'RECIPE FIRST: For homemade cooked meals or homemade components of mixed meals, call search_my_meals by dish name before choosing generic prepared foods; use ingredient search if necessary and list_my_meals for a broader overview. Match recipe identity and ingredients using get_meal_detail. Reuse an existing matching recipe rather than creating a duplicate.',
        'If a dish was discussed earlier, use the actual recipe and quantities from available conversation context. Retrieve prior context if the client supports it; never claim access to unavailable history. For a sandwich, for example, reuse a homemade shredded beef and vegetable recipe as one component alongside bread and toppings.',
        'If no saved recipe matches, use the actual ingredients and quantities to calculate nutrition. Create a saved recipe when the user requests it or authorizes saving a reusable dish. Otherwise calculate or log its ingredients as appropriate. Never silently substitute a generic cooked dish for a known homemade recipe.',
        'For a portion of a saved recipe use preview_meal_fraction and log_meal_fraction. For weighed cooked portions divide eaten cooked weight by the measured total cooked weight, not the raw ingredient weight. Ask for missing material quantities or explain an explicitly labeled estimate and obtain agreement before an ambiguous write.',
        'For meal photos identify components and estimate quantities with uncertainty; ask about hidden ingredients, cooking fats or portion weights when material. Do not treat image estimates as exact.',
        'For individual foods use search_food, favor exact identity and Slovak names or Slovak-market products; retry in Czech only when needed. Never replace the correct product merely to get a Slovak label. The diary may display Czech database labels even when search is Slovak.',
        'Use grams for solids and millilitres for liquids when no unit is specified. For count-based amounts use get_food_portions and the natural unit. Use log_foods_batch for multi-component meals, including saved recipe fractions. Reuse a stable request ID on retries; ask before intentional duplicates. Compare ingredients for similar saved recipes. Before retrying uncertain writes, inspect the diary; never blindly repeat a write.',
      ].join(' '),
    },
  );
  registerTools(server, kt, batch);

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error('[mcp] request failed:', error);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' } });
    }
  }
});

// Pre-2026-07-28 clients open a GET stream and DELETE sessions; this revision
// has neither.
app.all('/mcp', (_req, res) => {
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32601, message: 'Method not allowed' } });
});

app.listen(config.port, () => {
  console.log(`kt-mcp listening on :${config.port}`);
  console.log(`MCP endpoint (public): ${mcpEndpoint.href}`);
});
