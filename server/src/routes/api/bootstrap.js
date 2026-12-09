import { publicIncarnationTag } from "./session/session-guard.js";
import { scopeSessionEvents } from "./session/session-events.js";
import { runtimeJobIncarnation } from "./plugin-rpc/runtime-job-worker.js";
import {
  conventionsOfPlugins,
  setWorldDataConventions
} from "../../world-data/conventions.js";
import {
  getRequestLlmOptions,
  withRequestLlmOptions
} from "../../request-llm-context.js";
import { memoryIngestLockId } from "../../lib/memory-ingest-lock.js";
import { createPluginReloadRoutes } from "./plugin-reload.js";
import { createPluginServiceAdmission } from "./bootstrap/plugin-service-admission.js";
import {
  mediaImageFlowRoutes,
  resolveMediaImageFlow
} from "./media-image-flow.js";
import { createUiSlotHost } from "../../ui-slots/host.js";
import { uiSlotRoutes } from "./ui-slots.js";
import {
  createRuntimeJobCredentials
} from "./plugin-rpc/runtime-job-credentials.js";
import { createSettledSessionLock } from "./plugin-rpc/settled-session-lock.js";
import {
  listSettlingRuntimeJobs,
  markRunnableSettlingJobs
} from "./plugin-rpc/jobs.js";
import { Hono } from "hono";
import { readRuntimeEnv } from "@covel/shared";
import {
  pluginRuntimeManifests,
  pluginDeclarations,
  resolvePluginRuntimeManifest,
  deriveBuiltinPluginIds
} from "@covel/plugin-loader";
import {
  createEventBus
} from "@covel/events";
import {
  PluginServiceRegistry,
  PluginExtensionHost,
  createHookPipeline,
  maybeSweepOldTraces
} from "@covel/runtime";
import { estimateTokens } from "@covel/context";
import { COMMUNITY_SERVER_CODE_ACTION } from "@covel/approval";
import {
  createInProcessSessionLock
} from "../../lib/session-lock.js";
import { makeErrorHandler } from "../../api-error.js";
import {
  createApplicationWork
} from "../../application-work.js";
import { sessionRoutes } from "./session.js";
import { pluginRoutes } from "./plugins.js";
import { frameworkRoutes } from "./framework.js";
import { stateRoutes } from "./state.js";
import { eventRoutes } from "./events.js";
import { createHealthRoutes } from "./health.js";
import { worldRoutes } from "./worlds.js";
import { messageRoutes } from "./messages.js";
import { characterRoutes } from "./characters.js";
import { actionRoutes } from "./actions.js";
import { turnControlRoutes } from "./turn-control-routes.js";
import { sessionTurnRoutes } from "./session-turns.js";
import { wugangMemoryRoutes } from "./wugang-memory.js";
import { wugangRecapRoutes } from "./wugang-recap.js";
import { explore3dRoutes } from "./explore3d.js";
import { mapModeRoutes } from "./map-mode.js";
import { setupRuntimeControlRoutes } from "./setup-runtime-control.js";
import { subscribeRoutes } from "./subscribe.js";
import { pluginDataRoutes } from "./plugin-data.js";
import { installRoutes } from "./install.js";
import { aiRoutes } from "./ai.js";
import { traceRoutes } from "./traces.js";
import {
  createPluginDiagnostics,
  RecentPluginServiceCalls
} from "./plugin-diagnostics.js";
import { mediaRoutes } from "./media.js";
import { resumeRoutes } from "./resume.js";
import {
  maybeSweepExpiredSuspensions,
  suspensionExpirer
} from "./suspension-sweep.js";
import { installTraceRetentionSource } from "../../lib/trace-retention-source.js";
import { createServerSettings } from "../../lib/server-settings.js";
import { createServerSettingsRoutes } from "./server-settings.js";
import { deriveHostProfile } from "../../host-profile.js";
import {
  createRuntimeJobWorker,
  parseActivatedRuntimeJobPayload,
  parseStagedRuntimeJobPayload
} from "./plugin-rpc/runtime-job-worker.js";
import { createRuntimeJobExecutor } from "./plugin-rpc/runtime-job-executor.js";
import { createPluginRpcRuntimeTurnRunner } from "./plugin-rpc/runtime-turn.js";
import { snapshotRoutes } from "./snapshots.js";
import { lorebookRoutes } from "./lorebook.js";
import { runtimeOutputRoutes } from "./runtime-outputs.js";
import { runtimeJobRoutes } from "./runtime-jobs.js";
import { pluginRpcRoutes } from "./plugin-rpc.js";
import { approvalRoutes, sessionApprovalRoutes } from "./approvals.js";
import {
  createBrowserWorkspaceCache,
  createBrowserWorkspaceRoutes
} from "./browser-workspace.js";
import { wrapStoreWithPluginDataEvents } from "./bootstrap/plugin-data-store-events.js";
import {
  CompactionFailureTracker,
  createBootstrapCompactorRunner,
  createTurnContextBudget
} from "./bootstrap/compactor.js";
import { discoverAndRegisterPlugins } from "./bootstrap/plugin-discovery.js";
import { setupPluginTools } from "./bootstrap/tools.js";
import { createBootstrapPluginEntries } from "./bootstrap/plugin-entry.js";
import { createRuntimeLoader } from "./bootstrap/runtime-loader.js";
import { createEventDirectory } from "./bootstrap/event-directory.js";
import { requestLlmServices } from "./bootstrap/request-llm-services.js";
import { createBootstrapMemorySystem } from "./bootstrap/memory.js";
import { createSearchablePluginDataResolver } from "./bootstrap/searchable-plugin-data.js";
import { createBootstrapPluginRpc } from "./bootstrap/plugin-rpc-wiring.js";
import { wrapStoreWithPluginDataEvents as wrapStoreWithPluginDataEvents2 } from "./bootstrap/plugin-data-store-events.js";
import {
  sessionApprovalScope,
  verifyResolvedSessionRead
} from "./session/session-guard.js";
async function bootstrapApi(config) {
  let eventTransport;
  let eventBus;
  const owned = {};
  try {
    const databaseUrl = readRuntimeEnv().databaseUrl;
    if (config.storeBackend === "pg" && databaseUrl) {
      const { createPgEventTransport } = await import("../../lib/pg-event-transport.js");
      eventTransport = await createPgEventTransport(databaseUrl);
      console.log(
        "[bootstrap] event bus transport: pg listen/notify (cross-pod fan-out enabled)"
      );
    }
    eventBus = createEventBus(config.store, {
      transport: eventTransport,
      requireSessionIncarnation: true
    });
    return await assembleApi(config, eventBus, owned);
  } catch (error) {
    await owned.closeTools?.();
    try {
      await owned.pluginEntries?.close();
    } catch {
      console.warn(
        "[bootstrap] failed to clean up plugin entries after startup failure"
      );
    }
    try {
      if (eventBus) await eventBus.close();
      else await eventTransport?.close?.();
    } catch {
      console.warn(
        "[bootstrap] failed to close event infrastructure after startup failure"
      );
    }
    throw error;
  }
}
async function assembleApi(config, eventBus, owned) {
  const sessionLock = config.sessionLock ?? createInProcessSessionLock();
  const tryWithCommitLock = sessionLock.tryWithLock?.bind(sessionLock);
  if (!tryWithCommitLock) {
    throw new Error("durable runtime jobs require a nonblocking session lock");
  }
  const memoryIngestLock = config.memoryIngestLock ?? createInProcessSessionLock();
  console.log(
    `[bootstrap] session lock: ${config.sessionLock ? "external (injected)" : "in-process"}`
  );
  const store = wrapStoreWithPluginDataEvents2(config.store, eventBus);
  const { registry, discoveryMap, failedDiscoveryMap, manifestCache } = await discoverAndRegisterPlugins({
    pluginsDir: config.pluginsDir,
    pluginsDirs: config.pluginsDirs,
    eventBus
  });
  setWorldDataConventions(conventionsOfPlugins(registry));
  const reservedPluginIds = deriveBuiltinPluginIds(registry.getAll().values());
  const eventDirectory = createEventDirectory({
    registry,
    resolvePluginDir: (pluginId) => discoveryMap.get(pluginId)?.rootPath
  });
  const prepareEventDeclarations = async (entry) => {
    await eventDirectory.prepareDeclarations(
      pluginDeclarations(entry).map(({ manifest }) => manifest),
      entry.rootPath
    );
  };
  await Promise.all(
    [...registry.getAll().values()].map(prepareEventDeclarations)
  );
  const resolveModel = (manifest, apiOverride) => apiOverride ?? manifest.model ?? (getRequestLlmOptions()?.slotOverrides?.slotBindings?.default !== void 0 ? "default" : void 0);
  const runtimeLoader = createRuntimeLoader({
    pluginRegistry: registry,
    discoveryMap,
    manifestCache,
    store,
    getApprovalGate: () => rpcApprovalGate
  });
  const loadRuntimeFn = runtimeLoader.loadRuntimeFn;
  const {
    tools,
    toolExecutor,
    prepareToolsForSession,
    clearSessionToolOverrides
  } = await setupPluginTools({
    store,
    eventDirectory
  });
  owned.closeTools = () => toolExecutor.close();
  const getPluginSource = (pluginId) => registry.get(pluginId)?.source;
  const { rpcRegistry, rpcExecutor, rpcApprovalGate } = createBootstrapPluginRpc();
  const isCommunityServerCodeApproved = (sessionId, pluginId) => {
    if (!sessionId) return Promise.resolve(false);
    return store.getSession(sessionId).then(
      (session) => Boolean(
        session && rpcApprovalGate.hasGrant(
          sessionId,
          pluginId,
          COMMUNITY_SERVER_CODE_ACTION,
          sessionApprovalScope(session, pluginId)
        )
      )
    );
  };
  const isCommunityHookApproved = async (sessionId, pluginId) => {
    const session = await store.getSession(sessionId);
    return Boolean(
      session && rpcApprovalGate.hasGrant(
        sessionId,
        pluginId,
        COMMUNITY_SERVER_CODE_ACTION,
        sessionApprovalScope(session, pluginId)
      )
    );
  };
  const serviceCalls = new RecentPluginServiceCalls();
  const serviceAdmission = createPluginServiceAdmission({
    store,
    registry,
    ensurePluginEntry: (pluginId, sessionId) => runtimeLoader.ensurePluginEntry(pluginId, sessionId),
    isEntryRetryDeferred: (pluginId) => owned.pluginEntries?.isEntryRetryDeferred(pluginId) ?? false
  });
  const services = new PluginServiceRegistry({
    onCallCompleted: (event) => serviceCalls.record(event),
    ...serviceAdmission.admission
  });
  const extensions = new PluginExtensionHost(
    services,
    void 0,
    (pluginId) => registry.get(pluginId)?.messages
  );
  const hookPipeline = createHookPipeline();
  const pluginEntries = owned.pluginEntries = await createBootstrapPluginEntries({
    sessionLock,
    discoveryMap,
    failedDiscoveryMap,
    manifestCache,
    pluginRegistry: registry,
    store,
    tools,
    hookPipeline,
    rpcRegistry,
    isCommunityServerCodeApproved,
    isCommunityHookApproved,
    runtimeLoader,
    prepareDeclarations: prepareEventDeclarations,
    onReload: async () => {
      setWorldDataConventions(conventionsOfPlugins(registry));
      for (const session of await store.listSessions())
        uiSlots.invalidateSession(session.id);
    },
    services,
    extensions
  });
  runtimeLoader.bindPluginEntry(pluginEntries.ensurePluginEntry);
  const withPluginSnapshot = (sessionId, fn, beforeCapture) => {
    let authority;
    return pluginEntries.withSnapshot(
      sessionId,
      () => authority.run(fn),
      async () => {
        await beforeCapture?.();
        authority = await serviceAdmission.capture(sessionId);
      }
    );
  };
  pluginEntries.watch();
  const pluginDiagnostics = createPluginDiagnostics({
    registry,
    tools,
    hooks: hookPipeline,
    rpc: rpcRegistry,
    services,
    extensions,
    calls: serviceCalls,
    isEntryPublished: pluginEntries.isEntryPublished,
    isServerCodeApproved: (session, pluginId) => rpcApprovalGate.hasGrant(
      session.id,
      pluginId,
      COMMUNITY_SERVER_CODE_ACTION,
      sessionApprovalScope(session, pluginId)
    )
  });
  const activatePluginServerCode = async (pluginId, sessionId) => {
    await pluginEntries.ensurePluginEntry(pluginId, sessionId);
  };
  const preloadPluginRuntimes = async (pluginId, sessionId) => {
    const failures = await runtimeLoader.preload(pluginId, sessionId);
    for (const failure of failures)
      console.error(
        `[bootstrap] runtime ${failure.runtimeId} of plugin ${pluginId} does not load: ${failure.error}`
      );
    return failures;
  };
  const runtimeEnv = readRuntimeEnv();
  const budgetSource = runtimeEnv.compactorContextWindow !== void 0 ? { contextWindowOverride: runtimeEnv.compactorContextWindow } : {};
  const compactionFailures = new CompactionFailureTracker();
  const compactorRunner = createBootstrapCompactorRunner({
    extensions,
    store,
    llmAdapter: config.llmAdapter,
    failures: compactionFailures,
    ...budgetSource
  });
  const turnContextBudget = createTurnContextBudget(budgetSource);
  const bootstrapMemory = createBootstrapMemorySystem({
    store,
    searchablePluginData: createSearchablePluginDataResolver({
      store,
      registry
    }),
    ...config.vectorBackend !== "none" && config.memoryEmbed ? { embed: config.memoryEmbed } : {},
    runIngestExclusive: (sessionId, task) => memoryIngestLock.withLock(memoryIngestLockId(sessionId), async () => {
      if (config.vectorBackend !== "none") {
        await config.ensureEmbeddingLock?.(sessionId);
      }
      return task();
    })
  });
  if (bootstrapMemory) {
    for (const t of bootstrapMemory.tools) {
      tools.registerBuiltin(t);
    }
  }
  const runtimeJobCredentials = createRuntimeJobCredentials();
  const createJobRunner = (job, requestServices, activeRuntimes, session, expectedApprovalScope) => {
    const incarnation = runtimeJobIncarnation(job.payload);
    if (!incarnation)
      throw new Error("Runtime job is missing its session incarnation");
    return createPluginRpcRuntimeTurnRunner({
      memorySystem: bootstrapMemory?.memorySystem,
      pluginRegistry: registry,
      store,
      eventBus: scopeSessionEvents(
        eventBus,
        job.sessionId,
        publicIncarnationTag(incarnation)
      ),
      sessionLock,
      sessionId: job.sessionId,
      withSnapshot: (fn, beforeCapture) => withPluginSnapshot(job.sessionId, fn, beforeCapture),
      session: {
        locale: session.locale,
        ...session.runtimeModelOverrides ? { runtimeModelOverrides: session.runtimeModelOverrides } : {}
      },
      activeRuntimes,
      approvalScopes: /* @__PURE__ */ new Map([[job.pluginId, expectedApprovalScope]]),
      deps: {
        loadRuntime: (manifest, locale) => loadRuntimeFn(manifest, locale, job.sessionId),
        llm: requestServices.llm,
        services,
        extensions,
        ...requestServices.gateway ? { gateway: requestServices.gateway } : {},
        ...config.pluginUtils ? { utils: config.pluginUtils } : {},
        getPluginSource,
        ...config.mediaStore ? { mediaStore: config.mediaStore } : {},
        toolExecutor,
        resolveModel,
        compactor: requestServices.compactor ?? compactorRunner,
        estimator: estimateTokens,
        contextBudget: turnContextBudget,
        eventDirectory
      },
      hookPipeline,
      resolveImageFlowRuntimeIds: async () => (await resolveMediaImageFlow(store, extensions, job.sessionId))?.assetRuntimeIds
    });
  };
  const executeRuntimeJob = createRuntimeJobExecutor({
    store,
    eventBus,
    registry,
    credentials: runtimeJobCredentials,
    createRunner: createJobRunner
  });
  const prepareRuntimeJobExecution = (job) => {
    const payload = parseStagedRuntimeJobPayload(job.payload) ?? parseActivatedRuntimeJobPayload(job.payload);
    if (!payload) return executeRuntimeJob({ llm: config.llmAdapter });
    const key = {
      jobId: job.jobId,
      sessionId: job.sessionId,
      expectedSessionIncarnation: payload.expectedSessionIncarnation
    };
    const entry = registry.get(job.pluginId);
    const parsed = entry && pluginRuntimeManifests(entry).find(
      ({ manifest: manifest2 }) => manifest2.name === job.runtimeId
    );
    const manifest = entry && parsed ? resolvePluginRuntimeManifest(entry, parsed.manifest) : void 0;
    const modelOverride = "modelOverride" in payload ? payload.modelOverride : void 0;
    const override = manifest?.outputKind === "story" && modelOverride ? modelOverride : payload.runtimeModelOverrides?.[job.runtimeId];
    const modelFor = (services2) => withRequestLlmOptions(
      services2?.llmOptions,
      () => manifest ? resolveModel(manifest, override) : override
    );
    let selectedServices = runtimeJobCredentials.peek(key);
    let handoff = selectedServices !== void 0;
    if (selectedServices?.canRun) {
      let ready = false;
      try {
        ready = selectedServices.canRun(modelFor(selectedServices));
      } catch {
      }
      if (!ready) {
        runtimeJobCredentials.discard(key);
        selectedServices = void 0;
        handoff = false;
      }
    }
    if (!selectedServices) {
      if (!config.canRunRuntimeJobWithServerServices?.({
        job,
        model: modelFor(void 0)
      }))
        return void 0;
      selectedServices = {
        llm: config.llmAdapter,
        gateway: config.pluginGateway,
        compactor: compactorRunner
      };
    }
    const execute = executeRuntimeJob(selectedServices, handoff);
    return async (claimed, control) => {
      runtimeJobCredentials.discard(key);
      await execute(claimed, control);
    };
  };
  const runtimeJobWorker = createRuntimeJobWorker({
    store,
    eventBus,
    tryWithCommitLock,
    execute: executeRuntimeJob({
      llm: config.llmAdapter,
      gateway: config.pluginGateway,
      compactor: compactorRunner
    }),
    prepareExecution: prepareRuntimeJobExecution
  });
  const uiSlots = createUiSlotHost({
    store,
    eventBus,
    extensionHost: extensions,
    services
  });
  const settledSessionLock = createSettledSessionLock({
    sessionLock,
    // Runs after the request handed its credentials over, so a job its
    // credentials can serve counts as runnable.
    listPendingJobs: async (sessionId) => markRunnableSettlingJobs(
      await listSettlingRuntimeJobs(store, sessionId),
      (job) => prepareRuntimeJobExecution(job) !== void 0
    ),
    wake: (sessionId) => runtimeJobWorker.wake(sessionId)
  });
  const app = new Hono();
  const applicationWork = config.applicationWork ?? createApplicationWork();
  app.use("*", applicationWork.middleware);
  const browserWorkspaceCache = createBrowserWorkspaceCache();
  const isDev = runtimeEnv.nodeEnv !== "production";
  app.onError(makeErrorHandler("[api] Route error", isDev));
  app.use("*", async (c, next) => {
    if (config.hostProfile) c.set("hostProfile", config.hostProfile);
    c.set("store", store);
    c.set("storeBackend", config.storeBackend);
    c.set("eventBus", eventBus);
    c.set("pluginRegistry", registry);
    c.set("pluginServices", services);
    c.set("pluginExtensions", extensions);
    c.set("uiSlots", uiSlots);
    c.set("llmAdapter", config.llmAdapter);
    if (config.pluginGateway) {
      c.set("pluginGateway", config.pluginGateway);
    }
    if (config.pluginUtils) {
      c.set("pluginUtils", config.pluginUtils);
    }
    c.set("loadRuntimeFn", loadRuntimeFn);
    c.set("toolExecutor", toolExecutor);
    c.set("resolveModel", resolveModel);
    c.set("compactorRunner", compactorRunner);
    c.set("turnContextBudget", turnContextBudget);
    c.set("hookPipeline", hookPipeline);
    c.set("eventDirectory", eventDirectory);
    if (bootstrapMemory) {
      c.set("memorySystem", bootstrapMemory.memorySystem);
    }
    c.set("rpcExecutor", rpcExecutor);
    c.set("rpcRegistry", rpcRegistry);
    c.set("rpcApprovalGate", rpcApprovalGate);
    c.set("sessionLock", sessionLock);
    c.set("memoryIngestLock", memoryIngestLock);
    c.set("runtimeJobWorker", runtimeJobWorker);
    c.set("runtimeJobCredentials", runtimeJobCredentials);
    c.set("settledSessionLock", settledSessionLock);
    c.set("prepareToolsForSession", prepareToolsForSession);
    c.set("clearSessionToolOverrides", clearSessionToolOverrides);
    c.set(
      "clearCompactionFailures",
      (id) => compactionFailures.reset(id)
    );
    c.set("clearBrowserWorkspace", browserWorkspaceCache.clearSession);
    c.set("getPluginSource", getPluginSource);
    c.set("activatePluginServerCode", activatePluginServerCode);
    c.set("preloadPluginRuntimes", preloadPluginRuntimes);
    c.set("hasPendingPluginEntry", pluginEntries.hasPendingEntry);
    c.set("isPluginEntryPublished", pluginEntries.isEntryPublished);
    c.set("withPluginSnapshot", withPluginSnapshot);
    c.set("reservedPluginIds", reservedPluginIds);
    if (config.worldsDirs) {
      c.set("worldsDirs", config.worldsDirs);
    }
    if (config.covelHome) {
      c.set("covelHome", config.covelHome);
    }
    if (config.vectorBackend !== "none" && config.ensureEmbeddingLock) {
      c.set("ensureEmbeddingLock", config.ensureEmbeddingLock);
    }
    if (config.vectorBackend !== "none" && config.memoryIndex) {
      c.set("memoryIndex", config.memoryIndex);
    }
    if (config.mediaStore) {
      c.set("mediaStore", config.mediaStore);
    }
    c.set("builtinToolNames", [...tools.builtinTools.keys()].sort());
    await next();
    const staleRead = await verifyResolvedSessionRead(c);
    if (staleRead) c.res = staleRead;
  });
  for (const mw of config.perRequestMiddleware ?? []) app.use("*", mw);
  app.use(
    "*",
    requestLlmServices({
      extensions,
      store,
      failures: compactionFailures,
      ...budgetSource
    })
  );
  app.route("/api/sessions", sessionRoutes);
  app.route("/api/sessions", stateRoutes);
  app.route("/api/sessions", messageRoutes);
  app.route("/api/sessions", characterRoutes);
  app.route("/api/sessions", pluginDataRoutes);
  app.route("/api/sessions", uiSlotRoutes);
  app.route("/api/sessions", mediaImageFlowRoutes);
  app.route("/api/sessions", resumeRoutes);
  app.route("/api/sessions", snapshotRoutes);
  app.route("/api/sessions", lorebookRoutes);
  app.route("/api/sessions", runtimeOutputRoutes);
  app.route("/api/sessions", runtimeJobRoutes);
  app.route("/api/sessions", pluginRpcRoutes);
  app.route("/api/sessions", turnControlRoutes);
  app.route("/api/sessions", sessionTurnRoutes);
  app.route("/api/sessions", wugangMemoryRoutes);
  app.route("/api/sessions", wugangRecapRoutes);
  app.route("/api/sessions", explore3dRoutes);
  app.route("/api/sessions", mapModeRoutes);
  app.route("/api/sessions", setupRuntimeControlRoutes);
  app.route("/api/sessions", sessionApprovalRoutes);
  app.route(
    "/api/sessions",
    createBrowserWorkspaceRoutes(browserWorkspaceCache)
  );
  app.route("/api/approvals", approvalRoutes);
  app.route("/api/plugins", createPluginReloadRoutes(pluginEntries));
  app.route("/api/plugins", pluginRoutes);
  app.route("/api/framework", frameworkRoutes);
  app.route("/api/events", eventRoutes);
  app.route("/api/events", subscribeRoutes);
  app.route("/api/worlds", worldRoutes);
  app.route(
    "/api/health",
    createHealthRoutes(store, config.storeBackend, {
      mediaBackend: config.mediaBackend,
      mediaStore: config.mediaStore,
      vectorBackend: config.vectorBackend
    })
  );
  app.route("/api/install", installRoutes);
  app.route("/api/ai", aiRoutes);
  app.route("/api/actions", actionRoutes);
  app.route("/api/traces", traceRoutes);
  app.route("/api/sessions", pluginDiagnostics.routes);
  app.route("/api/media", mediaRoutes);
  const serverSettings = createServerSettings(store, {
    playerWritable: (config.hostProfile ?? deriveHostProfile(runtimeEnv, { storeBackend: config.storeBackend })).retention.playerServerSettings
  });
  await serverSettings.load();
  installTraceRetentionSource(serverSettings);
  app.route(
    "/api/config/server-settings",
    createServerSettingsRoutes(serverSettings)
  );
  const suspensionSweep = {
    store,
    expire: suspensionExpirer({
      store,
      pluginRegistry: registry,
      sessionLock,
      eventBus,
      worker: runtimeJobWorker
    })
  };
  const startupMaintenance = maybeSweepExpiredSuspensions(suspensionSweep, {
    force: true,
    // Only PostgreSQL can have another server process with a live claim.
    ...config.storeBackend === "pg" ? {} : { claimMaxAgeMs: 0 }
  }).catch(() => {
    console.warn("[suspension-sweep] startup sweep failed");
  }).then(() => maybeSweepOldTraces(store, { force: true })).then(() => void 0);
  runtimeJobWorker.wake();
  return {
    memorySystem: bootstrapMemory?.memorySystem,
    app,
    applicationWork,
    registry,
    store,
    eventBus,
    compactorRunner,
    runtimeJobWorker,
    startupMaintenance,
    closeTools: () => toolExecutor.close(),
    closePluginEntries: async () => {
      runtimeJobCredentials.clear();
      await uiSlots.close();
      await pluginEntries.close();
    },
    prepareToolsForSession
  };
}
export {
  bootstrapApi,
  wrapStoreWithPluginDataEvents
};
