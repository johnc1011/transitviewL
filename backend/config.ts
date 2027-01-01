import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface TransitViewConfig {
  city: {
    name: string;
    regionLabel: string;
    timezone: string;
    utcOffsetSeconds: number;
    center: { lat: number; lon: number };
    maxRegionDistanceKm: number;
  };
  feeds: {
    userAgent: string;
    staticGtfsUrl: string;
    staticDownloadTimeoutSeconds: number;
    realtime: {
      positionsUrl: string;
      tripsUrl: string;
      fetchDeadlineSeconds: number;
    };
    osm: {
      overpassEndpoints: string[];
      queryTimeoutSeconds: number;
      cacheMaxAgeDays: number;
      maxOverrideDistanceMeters: number;
      minValidNodes: number;
      bboxPadDegrees: number;
    };
  };
  storage: {
    demandKeyId: string;
    realtimeSnapshotKey: string;
    staticPointerKey: string;
    staticVersionsPrefix: string;
    staticDatabaseFilename: string;
    mapRoutesFilename: string;
    rollingPointerKey: string;
    rollingVersionsPrefix: string;
    rollingDatabaseFilename: string;
    routesPointerKey: string;
    routesBlobPrefix: string;
    osmCacheKey: string;
  };
  compression: {
    realtimeSnapshotGzipLevel: number;
    rollingTimetableGzipLevel: number;
    routeGeometryGzipLevel: number;
  };
  realtime: {
    inactivitySeconds: number;
    staleAfterSeconds: number;
    futureClockSkewSeconds: number;
    vehicleMaxAgeSeconds: number;
    cadenceSeconds: number;
    pendingGraceSeconds: number;
    ownerLeaseSeconds: number;
    maxSnapshotBytes: number;
    snapshotCacheFreshMs: number;
    snapshotCacheStaleMs: number;
    startupReadBudgetMs: number;
    demandWakeCooldownSeconds: number;
  };
  timetable: {
    rollingStartHour: number;
    rollingWindowHours: number;
    rollingLookbackMinutes: number;
    arrivalLookaheadHours: number;
    maxFullDbBytes: number;
    maxFullDbReadBytes: number;
    maxRollingDbBytes: number;
    manifestCacheTtlMs: number;
    staticRetentionDays: number;
    rollingRetentionDays: number;
  };
  routes: {
    allowedRouteTypes: number[];
    activeWindowDays: number;
    retentionDays: number;
    uploadWorkers: number;
    minStartRemainingMs: number;
    minUploadRemainingMs: number;
    manifestCacheTtlMs: number;
    maxManifestBytes: number;
    maxBlobBytes: number;
    maxDecompressedBlobBytes: number;
    maxCacheEntries: number;
    maxCacheBytes: number;
    maxMapRoutesBytes: number;
  };
  arrivals: {
    maxUpcomingArrivals: number;
    scheduledDuplicateWindowSeconds: number;
    passedGraceSeconds: number;
    nextStopGraceSeconds: number;
    offRouteFirstStopMeters: number;
    offRouteNearestStopMeters: number;
    preStartGraceSeconds: number;
    forecastHealthCacheSeconds: number;
    forecastHealthMinSample: number;
  };
  session: {
    ttlSeconds: number;
    touchCoalesceSeconds: number;
    immediateWakeIdleSeconds: number;
    maxSelectedStops: number;
    maxBodyBytes: number;
  };
  map: {
    tileUrl: string;
    tileAttribution: string;
    maxZoom: number;
    defaultZoom: number;
    savedLocationZoom: number;
    minStopSelectZoom: number;
    stopSnapCloseZoom: number;
    stopSnapCloseMeters: number;
    stopSnapDefaultMeters: number;
    maxViewportStops: number;
    maxVehicles: number;
    startupPositionsSpanDegrees: number;
    startupPositionsTimeoutMs: number;
    maxRouteCacheEntries: number;
  };
  frontend: {
    localApiOrigin: string;
    polling: {
      intervalMs: number;
      requestTimeoutMs: number;
      fastStartupInitialMs: number;
      fastStartupInitialWindowMs: number;
      fastStartupSecondaryMs: number;
      fastStartupSecondaryWindowMs: number;
      maxBackoffMs: number;
      jitterMs: number;
    };
    inactivity: {
      idlePromptMs: number;
      gracePauseMs: number;
    };
    spokenArrivals: {
      intervalMs: number;
      maxAnnouncements: number;
    };
    ui: {
      countdownRefreshMs: number;
      markerPruneIntervalMs: number;
      gpsInitialTimeoutMs: number;
      mapNoticeDurationMs: number;
      stopsRefreshDebounceMs: number;
      stopsInitialRefreshDelayMs: number;
      maxSavedListNameLength: number;
      maxVehicleCsvCache: number;
    };
  };
  server: {
    localHost: string;
    localPort: number;
    defaultAllowedOrigins: string[];
    requestTimeoutMs: number;
    headersTimeoutMs: number;
    keepAliveTimeoutMs: number;
    routeGeometryCacheSeconds: number;
    stopsCacheSeconds: number;
  };
  deployment: {
    defaultRegion: string;
    defaultStackName: string;
    dailyRefreshSchedule: string;
    collectorSchedule: string;
    webMaxEnvironments: number;
    webRateLimit: number;
    logRetentionDays: number;
    noncurrentVersionExpirationDays: number;
    packageRetentionDays: number;
    metricNamespace: string;
    collectorMetricNamespace: string;
  };
}

export function resolveConfigPath(explicitPath?: string): string {
  if (explicitPath) return explicitPath;
  if (process.env.TRANSITVIEW_CONFIG_PATH) return process.env.TRANSITVIEW_CONFIG_PATH;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'transitview.config.json'),
    join(here, '..', 'transitview.config.json'),
    join(process.cwd(), 'transitview.config.json'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Could not locate transitview.config.json (searched: ${candidates.join(', ')})`);
}

export function loadConfig(explicitPath?: string): TransitViewConfig {
  const path = resolveConfigPath(explicitPath);
  return JSON.parse(readFileSync(path, 'utf8')) as TransitViewConfig;
}

export const CONFIG: TransitViewConfig = loadConfig();
