/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

export type {
  Tina4Request,
  Tina4Response,
  RouteHandler,
  RouteDefinition,
  RouteMeta,
  RouteShape,
  Tina4Config,
  Middleware,
  MiddlewareClass,
  MiddlewareSpec,
  UploadedFile,
  CookieOptions,
  WebSocketRouteHandler,
  WebSocketRouteDefinition,
} from "./types.js";

export { startServer, resolvePortAndHost, loopbackBindHosts, handle, start, stop, httpReason, resolveTemplate, resetTemplateCache, templateAutoRoutingEnabled, isBannerSuppressed } from "./server.js";
export { background, stopAllBackgroundTasks, backgroundTaskCount } from "./background.js";
export { onShutdown, isShuttingDown, resolveShutdownBudget, drainWholeSeconds, ShutdownCoordinator, ShutdownConfigError, shutdownCoordinator } from "./shutdown.js";
export type { ShutdownBudget, ShutdownHandle, ShutdownState } from "./shutdown.js";
export {
  tcpService,
  tcp,
  TcpService,
  TcpConnection,
  registeredTcpServices,
  clearTcpRegistry,
  startAllTcpServices,
  stopAcceptingAllTcpServices,
  drainAllTcpServices,
} from "./tcp.js";
export type {
  TcpServiceOptions,
  TcpConnectHandler,
  TcpDataHandler,
  TcpCloseHandler,
  TcpLineHandler,
} from "./tcp.js";
export { Router, RouteGroup, RouteRef, WsRouteRef, defaultRouter, runRouteMiddlewares, resolveStringMiddleware, isTrailingSlashRedirectEnabled } from "./router.js";
export { get, post, put, patch, del, any, websocket, del as delete } from "./router.js";
export type { RouteInfo } from "./router.js";
export { discoverRoutes, DiscoveryError } from "./routeDiscovery.js";
export { MiddlewareChain, MiddlewareRunner, MiddlewareProtocolError, MiddlewareConfigError, cors, requestLogger, CorsMiddleware, CorsConfigError, resolveCorsPolicy, RequestLogger, SecurityHeadersMiddleware, CsrfMiddleware, attachCsrfFromEnv } from "./middleware.js";
export type { CorsConfig } from "./middleware.js";
export { createRequest, makeCaseInsensitiveHeaders, parseMultipart, saveUpload } from "./request.js";
export type { FormValue } from "./request.js";
export {
  createResponse, errorResponse, setDefaultTemplatesDir, getFrond, setFrond, getFrameworkFrond,
  acceptPrefersJson, wantsJson, negotiatedErrorBody,
  ResponseSerializationError, ResponseAlreadyCommitted, toResponseData, toResponseJson, isoInstant, MIME_TABLE,
  isAnswered, commitResponse,
} from "./response.js";
export { tryServeStatic } from "./static.js";
export { loadEnv, getEnv, requireEnv, hasEnv, allEnv, resetEnv, isTruthy } from "./dotenv.js";
export { Env } from "./env.js";
export { Log, LogConfigurationError, LogArgumentError, LogWriteError } from "./logger.js";
export {
  healthPath, readinessPath, isSystemPath, SystemRouteError, SystemRoutes, validateSystemPath,
  resolveSystemPaths, resolveReadinessTimeout, configureSystemRoutes, currentSystemRoutes,
  HEALTH_DEFAULT, HEALTH_ALIAS, READY_DEFAULT, READY_ALIAS, READINESS_TIMEOUT_DEFAULT,
} from "./health.js";
export type { SystemPaths } from "./health.js";
export { Readiness, READINESS_NAME_PATTERN } from "./readiness.js";
export type { ReadinessCheck, ReadinessCheckResult, ReadinessOwner } from "./readiness.js";
export {
  rateLimiter, RateLimiter, RateLimiterMiddleware, RateLimitConfigError, RateLimitProviderUnavailable, RateLimitCoordinator,
  MemoryRateLimitStore, RedisRateLimitStore, rateLimitCoordinator, isRateLimitDegraded, loadRateLimitPolicy,
  parseRateLimitPolicy, currentRateLimitPolicy,
} from "./rateLimiter.js";
export {
  isTrustedProxy, trustedProxyNetworks, resolveClientIp, resetTrustedProxyCache, parseTrustedProxies,
  TrustedProxyConfigError,
} from "./trustedProxy.js";
export type { RateLimiterConfig, RateLimitDecision, RateLimitPolicy, RateLimitStore } from "./rateLimiter.js";
export {
  HTTP_OK, HTTP_CREATED, HTTP_ACCEPTED, HTTP_NO_CONTENT,
  HTTP_MOVED, HTTP_REDIRECT, HTTP_NOT_MODIFIED,
  HTTP_BAD_REQUEST, HTTP_UNAUTHORIZED, HTTP_FORBIDDEN,
  HTTP_NOT_FOUND, HTTP_METHOD_NOT_ALLOWED, HTTP_CONFLICT,
  HTTP_GONE, HTTP_UNPROCESSABLE, HTTP_TOO_MANY,
  HTTP_SERVER_ERROR, HTTP_BAD_GATEWAY, HTTP_UNAVAILABLE,
  APPLICATION_JSON, APPLICATION_XML, APPLICATION_FORM,
  APPLICATION_OCTET, TEXT_HTML, TEXT_PLAIN, TEXT_CSV, TEXT_XML,
} from "./constants.js";
export {
  getToken, validToken, getPayload,
  hashPassword, checkPassword, needsRehash, MAX_PASSWORD_ITERATIONS,
  authMiddleware,
  refreshToken, authenticateRequest, validateApiKey,
  tokenLifetimeMinutes, bearerFromHeader, isIdentityPayload,
  ensureDevSecret,
  resolveAlgorithm, algorithmAvailable, availableAlgorithms,
  Auth,
} from "./auth.js";
export { Session, FileSessionHandler, RedisSessionHandler, buildSessionCookie, isSecureScheme, isValidSessionId, sessionCookieName, VALID_SESSION_BACKENDS, CANONICAL_SESSION_BACKENDS } from "./session.js";
export type { SessionConfig, SessionHandler } from "./session.js";
export { I18n } from "./i18n.js";
export { FakeData, SeedError } from "./fakeData.js";
export { Queue } from "./queue.js";
export type { QueueConfig, QueueJob, ProcessOptions } from "./queue.js";
export { createJob } from "./job.js";
export type { JobData, JobQueueBridge } from "./job.js";
export { Mqtt, MqttError, MqttTimeoutError } from "./mqtt.js";
export type { MqttOptions, ParsedMqttUrl } from "./mqtt.js";
export { MqttMessage } from "./mqttMessage.js";
export type { MqttAcknowledger } from "./mqttMessage.js";
export { GraphQL, ParseError, graphqlEndpoint, graphqlAutoSchemaEnabled, graphqlMaxDepth } from "./graphql.js";
export type { GraphQLField, ResolverFn, GraphQLResult } from "./graphql.js";
export {
  WebSocketServer,
  devReloadWs,
  computeAcceptKey, parseUpgradeHeaders, buildFrame, parseFrame, originAllowed,
  maxFrameSize, DEFAULT_MAX_FRAME_SIZE, FrameLengthError,
  wsToken, wsAuthorized, offeredBearerSubprotocol, serveWebSocketRoute, wsRouteManager,
  OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG,
  CLOSE_NORMAL, CLOSE_GOING_AWAY, CLOSE_PROTOCOL_ERROR, CLOSE_POLICY_VIOLATION,
} from "./websocket.js";
export type { WebSocketClient } from "./websocket.js";
export { maxConnections, DEFAULT_MAX_CONNECTIONS, atConnectionCap } from "./websocket.js";
export { ServiceRunner, Tina4Service, matchCronField, matchesCron } from "./service.js";
export type { ServiceOptions, ServiceContext, ServiceHandler, ServiceInfo } from "./service.js";
export { responseCache, clearCache, cacheStats, cacheGet, cacheSet, cacheDelete, cacheClear, cacheBackendStats, sweep, createBackend, _resetBackend } from "./cache.js";
export type { ResponseCacheConfig, CacheBackend } from "./cache.js";
export { Api, ApiStreamError, parseLineStream, parseSseStream } from "./api.js";
export { guardUrl, isBlockedAddress, allowPrivateRequests, SsrfError, ALLOW_PRIVATE_ENV } from "./ssrf.js";
export type { ApiResult, ApiOptions, ApiTransport, DownloadResult, UploadOptions, StreamOptions, SseEvent } from "./api.js";
export { Context, defaultContext, existingContext, fts5Supported, _sharedContexts } from "./context/index.js";
export type { SearchHit } from "./context/index.js";
export { Events } from "./events.js";
export { DevAdmin, MessageLog, RequestInspector, ErrorTracker, DevMailboxStore, DevQueue, WsTracker, supervisorBaseUrl, devAdminLanguage, parseSeedRequest, buildSeedFieldMap } from "./devAdmin.js";
export {
  feedbackEnabled,
  feedbackWhitelist,
  feedbackIdentifyUser,
  feedbackIsWhitelisted,
  feedbackRateLimitOk,
  injectFeedbackWidget,
  handleFeedbackTurn,
  handleFeedbackWidgetJs,
  registerFeedbackRoutes,
} from "./feedback.js";
export { Messenger, MessengerConnectionError, createMessenger } from "./messenger.js";
export type { SendResult, EmailMessage } from "./messenger.js";
export { DevMailbox } from "./devMailbox.js";
export { WSDLService, WSDLOperation } from "./wsdl.js";
export type { WSDLOperationMeta } from "./wsdl.js";
export { HtmlElement, htmlElement, addHtmlHelpers, Raw, SafeString } from "./htmlElement.js";
// Crud (ADR-0094) lives in @tina4/orm, not core: it is an opt-in feature, not on
// every request path, so it must not enter core's eager import graph
// (lazyFeatureLoading). Import it from "tina4-nodejs/orm".
export { renderErrorOverlay, isDebugMode } from "./errorOverlay.js";
export {
  cspNonce,
  currentCspNonce,
  generateNonce,
  injectNonceIntoCsp,
  resolveCspHeader,
  runWithCspNonce,
  setCurrentNonce,
  clearCurrentNonce,
} from "./csp.js";
export { AI_TOOLS, isInstalled, showMenu, installSelected, installAll, generateContext } from "./ai.js";
export type { AiTool } from "./ai.js";
export { Sso, SSO, SsoError, SsoProviderUnavailable } from "./sso.js";
export type { SsoOptions } from "./sso.js";
export { Push, PushError, generateVapidKeys } from "./push.js";
export type { PushOptions, PushSubscription, PushResult, PushPayload } from "./push.js";
export { Ai, AiError, AiConfigError, AiHTTPError, AiTimeoutError, AiParseError } from "./aiClient.js";
export type { ChatResponse, AiMessage, AiChatOptions, AiEmbedOptions, AiEvent, ContentPart, AiMessageContent, AiToolDeclaration, AiToolChoice } from "./aiClient.js";
export type { ImapMessage, ImapFullMessage, ImapAttachment } from "./messenger.js";
export { LiteBackend } from "./queueBackends/liteBackend.js";
export { RabbitMQBackend, parseAmqpUrl } from "./queueBackends/rabbitmqBackend.js";
export type { RabbitMQConfig } from "./queueBackends/rabbitmqBackend.js";
export { KafkaBackend, kafkaSecurityConfig, kafkaOffsetReset } from "./queueBackends/kafkaBackend.js";
export type {
  KafkaConfig,
  KafkaSecurityConfig,
  KafkaClientConfig,
} from "./queueBackends/kafkaBackend.js";
export { MongoBackend } from "./queueBackends/mongoBackend.js";
export type { MongoConfig as MongoQueueConfig } from "./queueBackends/mongoBackend.js";
export { DatabaseSessionHandler } from "./sessionHandlers/databaseHandler.js";
export type { DatabaseSessionConfig } from "./sessionHandlers/databaseHandler.js";
export { MongoSessionHandler } from "./sessionHandlers/mongoHandler.js";
export type { MongoSessionConfig } from "./sessionHandlers/mongoHandler.js";
export { ValkeySessionHandler } from "./sessionHandlers/valkeyHandler.js";
export type { ValkeySessionConfig } from "./sessionHandlers/valkeyHandler.js";
export { tests, expectEqual, expectRaises, expectTrue, expectFalse, runAll, runAllAsync, reset } from "./testing.js";
export { TestClient, TestResponse } from "./testClient.js";
export { Tina4Test, AssertionError as Tina4AssertionError } from "./test.js";
export type { TestRunResults } from "./test.js";
export { Container, container } from "./container.js";
export { Validator } from "./validator.js";
export type { ValidationError } from "./validator.js";
export type { WebSocketConnection } from "./websocketConnection.js";
export {
  RedisBackplane, NATSBackplane, createBackplane,
  WsBackplaneManager, buildEnvelope, WS_BACKPLANE_CHANNEL,
} from "./websocketBackplane.js";
export type {
  WebSocketBackplane, WsEnvelope, WsEnvelopeKind, WsBackplaneLogger,
} from "./websocketBackplane.js";
export {
  McpServer, mcpTool, mcpResource, registerDevTools, getDefaultDevServer,
  encodeResponse, encodeError, encodeNotification, decodeRequest,
  schemaFromParams, isLocalhost, isLoopback, mcpEnabled, isRequestAllowed, mcpPort,
  PARSE_ERROR, INVALID_REQUEST, METHOD_NOT_FOUND, INVALID_PARAMS, INTERNAL_ERROR,
} from "./mcp.js";
export type { JsonRpcMessage, McpToolDefinition, McpResourceDefinition, JsonSchema, McpToolParam } from "./mcp.js";
export { Plan } from "./plan.js";
export type { PlanStep, ParsedPlan, PlanSummary, ExecutionSummary, CurrentPlan } from "./plan.js";
export { ProjectIndex } from "./projectIndex.js";
export type { FileEntry, FileRoute } from "./projectIndex.js";
export { Docs } from "./docs.js";
export type { DocsHit, ClassSpec, MethodSpec, IndexEntry, DriftHit } from "./docs.js";
export { writeMcpDiscovery } from "./docsAutoDiscovery.js";
export {
  takeOverPort, selectablePids, inContainer, isDev, noTakeoverOptedOut,
  writePidfile, readPidfile, removePidfile, pidfilePath, runtimeDir,
  TAKEOVER_NOTHING, TAKEOVER_KILLED, TAKEOVER_REFUSED_FOREIGN, TAKEOVER_REFUSED_OPTOUT,
  TAKEOVER_REFUSED_PROD, TAKEOVER_SKIPPED_CONTAINER, TAKEOVER_REFUSALS,
} from "./portTakeover.js";
export type { TakeoverResult } from "./portTakeover.js";
export { resolveFrameworkVersion, TINA4_VERSION } from "./version.js";
