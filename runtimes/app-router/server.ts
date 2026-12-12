import { timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";

import { AppAiRouter, AppAiRouterError, type AppAiRouteRequest } from "../../core/workforce/app-ai-router";
import {
  AppBrainGateway,
  type AppBrainMemorySelectionRequest,
  type AppBrainResearchRequest,
} from "../../core/workforce/app-brain-gateway";
import { assertKingsInferenceSovereignty, registerConfiguredKingsInference, resolveKingsIntelligenceMode, resolveKingsProviderOrder, type KingsIntelligenceMode } from "../../core/workforce/inference-sovereignty";
import {
  POWERHOUSE_DOMAIN_POLICY_VERSION,
  PowerhouseServiceDomainError,
  applyPowerhouseServiceDomain,
  listPowerhouseServiceDomains,
  resolvePowerhouseServiceDomain,
  type PowerhouseServiceDomainProfile,
} from "../../core/workforce/powerhouse-service-domain";
import {
  getPowerhouseQualificationPolicy,
} from "../../core/workforce/powerhouse-domain-qualification";
import { ProviderAdapterRegistry } from "../../core/workforce/provider-adapters";
import { WebAccessAdapter } from "../../core/workforce/web-access";
import { MonthlyUsageAuthority, UsageAccessError } from "../../core/workforce/monthly-usage-authority";
import { redeemFamilyPasscode, validateFamilyInvitations, type FamilyInvitation } from "../../core/workforce/family-passcode";

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_PORT = 8790;
const DEFAULT_RESPONSES_APP_ID = "authors.forge";
const APP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const RESPONSE_ROLES = new Set(["system", "user", "assistant", "tool"]);
const DEFAULT_RESEARCH_MAX_SOURCES = 8;
const DEFAULT_RESEARCH_MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_RESEARCH_TIMEOUT_MS = 15_000;

export interface RouterRuntimeConfig {
  host: string;
  port: number;
  accessToken?: string;
  providerOrder: string[];
  intelligenceMode?: KingsIntelligenceMode;
  researchMaxSources: number;
  researchMaxResponseBytes: number;
  researchTimeoutMs: number;
  researchAllowedHosts?: string[];
  usageAccountsFile?: string;
  usageLedgerFile?: string;
  familyInvitationsFile?: string;
}

type ResponsesRole = "system" | "user" | "assistant" | "tool";

interface ParsedResponsesRequest {
  routeRequest: AppAiRouteRequest;
  serviceDomain?: PowerhouseServiceDomainProfile;
}

function parsePort(raw: string | undefined): number {
  const value = Number.parseInt(raw ?? String(DEFAULT_PORT), 10);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error("KINGS_APP_ROUTER_PORT must be an integer between 1 and 65535");
  }
  return value;
}

function parsePositiveInteger(raw: string | undefined, name: string, fallback: number, max: number): number {
  const value = Number.parseInt(raw ?? String(fallback), 10);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}`);
  }
  return value;
}

function parseAllowedHosts(raw: string | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined;
  const hosts = [...new Set(
    raw.split(",").map((value) => value.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean),
  )];
  if (hosts.length > 128) throw new Error("KINGS_APP_RESEARCH_ALLOWED_HOSTS may contain at most 128 hosts");
  for (const host of hosts) {
    if (!/^[a-z0-9.-]+$/.test(host) || host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
      throw new Error(`KINGS_APP_RESEARCH_ALLOWED_HOSTS contains an invalid host: ${host}`);
    }
  }
  return hosts;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RouterRuntimeConfig {
  const host = env.KINGS_APP_ROUTER_BIND?.trim() || "127.0.0.1";
  const accessToken = env.KINGS_APP_ROUTER_TOKEN?.trim() || undefined;
  if (!["127.0.0.1", "::1", "localhost"].includes(host) && !accessToken) {
    throw new Error("KINGS_APP_ROUTER_TOKEN is required when the app router binds beyond loopback");
  }
  const familyInvitationsFile = env.KINGS_APP_FAMILY_INVITATIONS_FILE?.trim() || undefined;
  if (familyInvitationsFile && (!accessToken || accessToken.length < 24)) {
    throw new Error("Family access requires a private owner router token of at least 24 characters");
  }
  const usageAccountsFile = env.KINGS_APP_USAGE_ACCOUNTS_FILE?.trim() || undefined;
  const usageLedgerFile = env.KINGS_APP_USAGE_LEDGER_FILE?.trim() || undefined;
  if (Boolean(usageAccountsFile) !== Boolean(usageLedgerFile)) {
    throw new Error("KINGS_APP_USAGE_ACCOUNTS_FILE and KINGS_APP_USAGE_LEDGER_FILE must be set together");
  }
  if (usageAccountsFile && (!accessToken || accessToken.length < 24)) {
    throw new Error("Paid account metering requires a private owner KINGS_APP_ROUTER_TOKEN with at least 24 characters");
  }
  const providerOrder = (env.KINGS_APP_ROUTER_PROVIDER_ORDER ?? "omniroute,9router,ollama-internal")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (providerOrder.length === 0) throw new Error("KINGS_APP_ROUTER_PROVIDER_ORDER must contain at least one provider");
  const intelligenceMode = resolveKingsIntelligenceMode(env);
  const providerOrder = resolveKingsProviderOrder(env, intelligenceMode);
  return {
    host,
    port: parsePort(env.KINGS_APP_ROUTER_PORT),
    accessToken,
    ...(usageAccountsFile ? { usageAccountsFile, usageLedgerFile } : {}),
    ...(familyInvitationsFile ? { familyInvitationsFile } : {}),
    providerOrder,
    intelligenceMode,
    researchMaxSources: parsePositiveInteger(
      env.KINGS_APP_RESEARCH_MAX_SOURCES,
      "KINGS_APP_RESEARCH_MAX_SOURCES",
      DEFAULT_RESEARCH_MAX_SOURCES,
      50,
    ),
    researchMaxResponseBytes: parsePositiveInteger(
      env.KINGS_APP_RESEARCH_MAX_RESPONSE_BYTES,
      "KINGS_APP_RESEARCH_MAX_RESPONSE_BYTES",
      DEFAULT_RESEARCH_MAX_RESPONSE_BYTES,
      8 * 1024 * 1024,
    ),
    researchTimeoutMs: parsePositiveInteger(
      env.KINGS_APP_RESEARCH_TIMEOUT_MS,
      "KINGS_APP_RESEARCH_TIMEOUT_MS",
      DEFAULT_RESEARCH_TIMEOUT_MS,
      120_000,
    ),
    researchAllowedHosts: parseAllowedHosts(env.KINGS_APP_RESEARCH_ALLOWED_HOSTS),
  };
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function authorized(request: IncomingMessage, accessToken?: string): boolean {
  if (!accessToken) return true;
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return false;
  return safeEqual(authorization.slice("Bearer ".length), accessToken);
}

function responsesAppId(request: IncomingMessage): string {
  const header = request.headers["x-kings-app-id"];
  if (header === undefined) return DEFAULT_RESPONSES_APP_ID;
  if (Array.isArray(header)) {
    throw new AppAiRouterError("INVALID_APP_ID", "x-kings-app-id must contain exactly one app id.");
  }
  const appId = header.trim();
  if (!APP_ID_PATTERN.test(appId)) {
    throw new AppAiRouterError(
      "INVALID_APP_ID",
      "x-kings-app-id must be 2 to 64 lowercase letters, numbers, dots, underscores, or hyphens.",
    );
  }
  return appId;
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  });
  response.end(payload);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const contentType = String(request.headers["content-type"] ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    throw new AppAiRouterError("UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json.", 415);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new AppAiRouterError("PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB.", 413);
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new AppAiRouterError("INVALID_JSON", "Request body must contain valid JSON.");
  }
}

function requireObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppAiRouterError("INVALID_REQUEST", "Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

function parseResponsesInput(input: unknown): Array<{ role: ResponsesRole; content: string }> {
  if (typeof input === "string" && input.trim()) {
    return [{ role: "user", content: input }];
  }
  if (!Array.isArray(input) || input.length < 1 || input.length > 100) {
    throw new AppAiRouterError("INVALID_RESPONSES_INPUT", "input must be a non-empty string or an array of 1 to 100 role/content messages.");
  }
  return input.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new AppAiRouterError("INVALID_RESPONSES_INPUT", `input[${index}] must be an object.`);
    }
    const record = entry as Record<string, unknown>;
    const role = record.role;
    const content = record.content;
    if (typeof role !== "string" || !RESPONSE_ROLES.has(role)) {
      throw new AppAiRouterError("INVALID_RESPONSES_ROLE", `input[${index}].role is not supported.`);
    }
    if (typeof content !== "string" || content.length < 1 || content.length > 100_000) {
      throw new AppAiRouterError("INVALID_RESPONSES_CONTENT", `input[${index}].content must contain 1 to 100000 characters.`);
    }
    return { role: role as ResponsesRole, content };
  });
}

function parseResponsesRequest(body: unknown, appId: string): ParsedResponsesRequest {
  const record = requireObject(body);
  const model = record.model;
  if (typeof model !== "string" || !model.trim()) {
    throw new AppAiRouterError("INVALID_RESPONSES_MODEL", "model must be a non-empty string.");
  }
  const maxOutputTokens = record.max_output_tokens;
  if (maxOutputTokens !== undefined && (!Number.isInteger(maxOutputTokens) || Number(maxOutputTokens) < 1 || Number(maxOutputTokens) > 65_536)) {
    throw new AppAiRouterError("INVALID_MAX_OUTPUT_TOKENS", "max_output_tokens must be an integer between 1 and 65536.");
  }
  const temperature = record.temperature;
  if (temperature !== undefined && (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new AppAiRouterError("INVALID_TEMPERATURE", "temperature must be between 0 and 2.");
  }
  const routeRequest: AppAiRouteRequest = {
    appId,
    messages: parseResponsesInput(record.input),
    ...(model.trim().toLowerCase() === "auto" ? {} : { modelId: model.trim() }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens: Number(maxOutputTokens) }),
    ...(temperature === undefined ? {} : { temperature }),
    requiredCapabilities: ["reasoning"],
    allowToolProposals: false,
  };
  if (record.service_domain === undefined) return { routeRequest };
  try {
    const serviceDomain = resolvePowerhouseServiceDomain(record.service_domain);
    return {
      routeRequest: applyPowerhouseServiceDomain(routeRequest, serviceDomain),
      serviceDomain,
    };
  } catch (error) {
    if (error instanceof PowerhouseServiceDomainError) {
      throw new AppAiRouterError(error.code, error.message);
    }
    throw error;
  }
}

export function createAppRouterRuntime(
  config = loadConfig(),
  providers = new ProviderAdapterRegistry(),
  webAccess?: WebAccessAdapter,
): http.Server {
  const intelligenceMode = config.intelligenceMode ?? "sovereign";
  if (providers.list().length === 0) registerConfiguredKingsInference(providers, process.env, intelligenceMode);
  assertKingsInferenceSovereignty(providers, intelligenceMode);
  const router = new AppAiRouter(providers, config.providerOrder);
  const researchWebAccess = webAccess ?? new WebAccessAdapter({
    allowedHosts: config.researchAllowedHosts,
    allowedMethods: ["GET"],
    allowedSchemes: ["https"],
    maxResponseBytes: config.researchMaxResponseBytes,
    timeoutMs: config.researchTimeoutMs,
    maxRedirects: 0,
    blockPrivateNetworks: true,
  });
  const brain = new AppBrainGateway(researchWebAccess, config.researchMaxSources);
  if (Boolean(config.usageAccountsFile) !== Boolean(config.usageLedgerFile)) {
    throw new Error("K.I.N.G.S. Usage: both private account manifest and ledger paths are required");
  }
  if (config.usageAccountsFile && (!config.accessToken || config.accessToken.length < 24)) {
    throw new Error("K.I.N.G.S. Usage: a private owner router token of at least 24 characters is required");
  }
  if (config.familyInvitationsFile && (!config.accessToken || config.accessToken.length < 24)) {
    throw new Error("K.I.N.G.S. Family: private owner token of at least 24 characters required");
  }
  const usageAuthority = config.usageAccountsFile && config.usageLedgerFile
    ? new MonthlyUsageAuthority(config.usageAccountsFile, config.usageLedgerFile)
    : undefined;

  const readFamilyInvitations = (): FamilyInvitation[] => {
    if (!config.familyInvitationsFile) return [];
    const data: unknown = JSON.parse(readFileSync(config.familyInvitationsFile, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid family manifest");
    const manifest = data as { version?: unknown; invitations?: unknown };
    if (manifest.version !== 1 || !Array.isArray(manifest.invitations)) throw new Error("Invalid family manifest");
    validateFamilyInvitations(manifest.invitations as FamilyInvitation[]);
    return manifest.invitations as FamilyInvitation[];
  };
  // Fail closed at startup, then reload per request for immediate owner revocation.
  readFamilyInvitations();
  // Bound concurrent family model executions independently of subscription quotas.
  // In-process only: distributed deployments require a shared admission controller.
  const familyInFlight = new Map<string, number>();
  const familyConcurrencyCap = 2;
  // Bound aggregate family work as well as per-credential work. Without this,
  // each additional invitation adds two unbounded provider execution slots.
  const familyGlobalConcurrencyCap = 16;
  let familyGlobalInFlight = 0;

  const server = http.createServer(async (request, response) => {
    const startedAt = Date.now();
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    try {
      if (request.method === "GET" && url.pathname === "/health") {
        return sendJson(response, 200, {
          ok: true,
          service: "kings-ai-app-router",
          providers: providers.listAvailable().map((provider) => provider.id),
          intelligenceMode,
        });
      }

      const isOwner = authorized(request, config.accessToken);
      const bearer = typeof request.headers.authorization === "string" &&
        request.headers.authorization.startsWith("Bearer ")
        ? request.headers.authorization.slice("Bearer ".length) : "";
      const familyId = !isOwner && config.familyInvitationsFile && bearer.startsWith("kings_family_")
        ? redeemFamilyPasscode(bearer, readFamilyInvitations()) : undefined;
      const subscriber = isOwner || familyId || bearer.length < 24 ? undefined : usageAuthority?.accountForToken(bearer);
      if (!isOwner && !subscriber && !familyId) {
        return sendJson(response, 401, { ok: false, error: "unauthorized" });
      }
      if (!isOwner && (subscriber || familyId) && ![
        "/v1/models", "/v1/powerhouse/domains", "/v1/usage",
        "/responses", "/v1/responses", "/v1/route",
      ].includes(url.pathname)) {
        return sendJson(response, 403, { ok: false, error: "owner_only_operation" });
      }
      const routeWithUsage = async (input: AppAiRouteRequest) => {
        // Family access is free of monthly subscription quotas, not exempt from
        // per-request resource safety limits. Enforce the cap before invoking a provider.
        if (familyId) {
          const familyOutputCap = 4096;
          // The direct /v1/route endpoint accepts raw messages, unlike the
          // normalized Responses endpoint. Bound total input before any provider call.
          const familyInputCap = 120_000;
          if (!Array.isArray(input.messages) || input.messages.length > 100 ||
            input.messages.some(message => !message || typeof message.content !== "string") ||
            input.messages.reduce((total, message) => total + message.content.length, 0) > familyInputCap) {
            throw new UsageAccessError("FAMILY_INPUT_CAP", 413, "Family request exceeds input resource limit");
          }
          if (input.maxOutputTokens !== undefined && (!Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens < 1 || input.maxOutputTokens > familyOutputCap)) {
            throw new UsageAccessError("FAMILY_OUTPUT_CAP", 403, "Family request exceeds per-request output limit");
          }
          const inFlight = familyInFlight.get(familyId) ?? 0;
          if (inFlight >= familyConcurrencyCap) {
            throw new UsageAccessError("FAMILY_CONCURRENCY_CAP", 429, "Family concurrent request limit reached");
          }
          if (familyGlobalInFlight >= familyGlobalConcurrencyCap) {
            throw new UsageAccessError("FAMILY_GLOBAL_CONCURRENCY_CAP", 429, "Family router capacity reached");
          }
          familyInFlight.set(familyId, inFlight + 1);
          familyGlobalInFlight += 1;
          try {
            return await router.route({ ...input, maxOutputTokens: input.maxOutputTokens ?? familyOutputCap });
          } finally {
            familyGlobalInFlight -= 1;
            const remaining = (familyInFlight.get(familyId) ?? 1) - 1;
            if (remaining <= 0) familyInFlight.delete(familyId);
            else familyInFlight.set(familyId, remaining);
          }
        }
        if (!subscriber || !usageAuthority) return router.route(input);
        // Apply a real provider-side output cap even if a subscriber omits it.
        const bounded = { ...input,
          maxOutputTokens: input.maxOutputTokens ?? Math.min(2048, subscriber.maxOutputTokens) };
        const hold = usageAuthority.reserve(subscriber, bounded);
        let result;
        try { result = await router.route(bounded); }
        catch (error) { hold.finish(); throw error; }
        hold.finish(result.success ? Math.max(1, result.usage.totalTokens) : undefined);
        return result;
      };

      if (request.method === "GET" && url.pathname === "/v1/usage") {
        if (isOwner) return sendJson(response, 200, { ok: true, role: "owner", unlimitedSubscription: true });
        if (familyId) return sendJson(response, 200, { ok: true, role: "family", unlimitedSubscription: true });
        return sendJson(response, 200, { ok: true, role: "subscriber",
          usage: usageAuthority!.snapshot(subscriber!) });
      }

      if (request.method === "GET" && url.pathname === "/v1/models") {
        const models = providers.listAvailable().flatMap((provider) => {
          const adapter = providers.get(provider.id);
          return adapter?.listModels() ?? [];
        });
        return sendJson(response, 200, { ok: true, models });
      }

      if (request.method === "GET" && url.pathname === "/v1/powerhouse/domains") {
        return sendJson(response, 200, {
          ok: true,
          policy_version: POWERHOUSE_DOMAIN_POLICY_VERSION,
          qualification_policy: getPowerhouseQualificationPolicy(),
          domains: listPowerhouseServiceDomains().map((profile) => ({
            id: profile.id,
            label: profile.label,
            required_capabilities: profile.requiredCapabilities,
            maximum_temperature: profile.maximumTemperature,
            qualification_note: "Routing policy is active; expert status requires separate measured domain evaluation.",
          })),
        });
      }

      if (request.method === "POST" && url.pathname === "/v1/brain/memory/select") {
        const result = brain.selectMemory(requireObject(await readJson(request)) as unknown as AppBrainMemorySelectionRequest);
        console.log(JSON.stringify({
          timestamp: new Date().toISOString(),
          event: "app_brain_memory_select",
          appId: result.appId,
          requestId: result.requestId,
          taskId: result.taskId,
          inspectedCount: result.inspectedCount,
          selectedCount: result.selected.length,
          durationMs: Date.now() - startedAt,
        }));
        return sendJson(response, 200, result);
      }

      if (request.method === "POST" && url.pathname === "/v1/brain/research/retrieve") {
        const result = await brain.retrieveResearch(requireObject(await readJson(request)) as unknown as AppBrainResearchRequest);
        console.log(JSON.stringify({
          timestamp: new Date().toISOString(),
          event: "app_brain_research_retrieve",
          appId: result.appId,
          requestId: result.requestId,
          taskId: result.taskId,
          sourceCount: result.sources.length,
          durationMs: Date.now() - startedAt,
        }));
        return sendJson(response, 200, result);
      }

      if (request.method === "POST" && (url.pathname === "/responses" || url.pathname === "/v1/responses")) {
        const appId = responsesAppId(request);
        const parsed = parseResponsesRequest(await readJson(request), appId);
        const result = await routeWithUsage(parsed.routeRequest);
        console.log(JSON.stringify({
          timestamp: new Date().toISOString(),
          event: "app_ai_responses",
          appId: result.appId,
          requestId: result.requestId,
          success: result.success,
          providerId: result.success ? result.providerId : undefined,
          modelId: result.success ? result.modelId : undefined,
          serviceDomain: parsed.serviceDomain?.id,
          attempts: result.attempts.length,
          durationMs: Date.now() - startedAt,
        }));
        if (!result.success) {
          const statusCode = result.code === "NO_ROUTABLE_MODEL" ? 503 : 502;
          return sendJson(response, statusCode, {
            error: { code: result.code, message: result.message },
            request_id: result.requestId,
            app_id: result.appId,
          });
        }
        return sendJson(response, 200, {
          id: result.requestId,
          object: "response",
          status: "completed",
          app_id: result.appId,
          model: result.modelId,
          provider: result.providerId,
          output_text: result.content,
          ...(parsed.serviceDomain ? {
            service_domain: parsed.serviceDomain.id,
            domain_policy_version: POWERHOUSE_DOMAIN_POLICY_VERSION,
            required_capabilities: [...parsed.serviceDomain.requiredCapabilities],
          } : {}),
          output: [{
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: result.content }],
          }],
          usage: {
            input_tokens: result.usage.inputTokens,
            output_tokens: result.usage.outputTokens,
            total_tokens: result.usage.totalTokens,
          },
        });
      }

      if (request.method === "POST" && url.pathname === "/v1/route") {
        const result = await routeWithUsage(requireObject(await readJson(request)) as unknown as AppAiRouteRequest);
        const statusCode = result.success ? 200 : result.code === "NO_ROUTABLE_MODEL" ? 503 : 502;
        console.log(JSON.stringify({
          timestamp: new Date().toISOString(),
          event: "app_ai_route",
          appId: result.appId,
          requestId: result.requestId,
          success: result.success,
          providerId: result.success ? result.providerId : undefined,
          modelId: result.success ? result.modelId : undefined,
          attempts: result.attempts.length,
          durationMs: Date.now() - startedAt,
        }));
        return sendJson(response, statusCode, result);
      }

      return sendJson(response, 404, { ok: false, error: "not_found" });
    } catch (error) {
      if (error instanceof AppAiRouterError || error instanceof UsageAccessError) {
        return sendJson(response, error.statusCode, { ok: false, error: error.code, message: error.message });
      }
      console.error(JSON.stringify({
        timestamp: new Date().toISOString(),
        event: "app_ai_router_error",
        message: error instanceof Error ? error.message : String(error),
      }));
      return sendJson(response, 500, { ok: false, error: "internal_error" });
    }
  });
  server.on("close", () => usageAuthority?.close());
  return server;
}

if (require.main === module) {
  const config = loadConfig();
  const server = createAppRouterRuntime(config);
  server.requestTimeout = 70_000;
  server.headersTimeout = 10_000;
  server.listen(config.port, config.host, () => {
    console.log(`K.I.N.G.S. App AI Router: http://${config.host}:${config.port}`);
  });
}
