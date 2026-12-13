/**
 * Public entry point of the for-os voice module (`@decaf-ts/for-os/voice`):
 * re-exports the configuration parser, the engine registry (including the
 * OpenAI-compatible {@link RemoteEngine}) and runtime seams, the shared FFmpeg
 * capture path, the dictation service, the managed-service helpers (per-user
 * paths, unit/plist rendering, single-instance lock and rotating log) and
 * manager, the paste/output pipeline, the optional tool-routing stack,
 * integrity verification and the recording tray adapter. Import from this
 * barrel rather than the internal modules so the surface stays stable.
 * @module for-os.voice
 */
export { parseConfig, parseHotkey, help } from "./config";
export type {
  Config,
  Engine,
  Output,
  PasteKeys,
  Backend,
  Language,
  Modifier,
  Mode,
  Shortcut,
} from "./config";

export { ENGINE_IDS } from "./engine-types";
export type {
  EngineId,
  EngineAvailability,
  EngineContext,
  RecordingSession,
  Transcript,
  VoiceEngine,
} from "./engine-types";

export {
  isEngineId,
  createEngine,
  createEngineContext,
  listEngines,
  describeEngines,
} from "./engines";
export type { EngineListing } from "./engines";

export {
  RemoteEngine,
  assertEndpoint,
  extractTranscript,
  modelsUrl,
  transcriptionUrl,
  defaultProbeTimeoutMs,
  defaultRequestTimeoutMs,
} from "./engines/remote";
export type { RemoteEngineOptions } from "./engines/remote";

export { createRuntime } from "./runtime";
export type {
  EngineRuntime,
  CommandResult,
  RunCommandAsync,
  ProbeCommand,
} from "./runtime";

export { runVoiceService, inputArgs } from "./service";
export type { VoiceServiceDependencies } from "./service";

export {
  SERVICE_LABEL,
  SERVICE_UNIT_NAME,
  resolveServicePaths,
  serviceDirectories,
} from "./service-paths";
export type { ServicePaths } from "./service-paths";

export {
  renderSystemdUnit,
  renderLaunchdPlist,
  parseSystemctlShow,
  parseLaunchctlList,
  renderUnsupportedGuidance,
  systemdQuote,
} from "./service-unit";
export type {
  ServiceUnitOptions,
  SystemdStatus,
  LaunchdStatus,
} from "./service-unit";

export {
  acquireInstanceLock,
  readInstancePid,
  isProcessAlive,
} from "./service-lock";
export type { InstanceLock, InstanceLockDependencies } from "./service-lock";

export {
  rotateLogBySize,
  RotatingLogWriter,
  defaultMaxLogBytes,
  defaultLogBackups,
} from "./service-log";
export type { RotateLogOptions, RotateLogDependencies } from "./service-log";

export {
  createServiceManager,
  defaultServiceFileSystem,
  resolveServiceCommand,
  formatServiceStatus,
} from "./service-manager";
export type {
  ServiceCommand,
  ServiceFileSystem,
  ServiceLastExit,
  VoiceServiceStatus,
  ServiceManagerDependencies,
  VoiceServiceManager,
} from "./service-manager";

export {
  runCommand,
  normalizeTranscript,
  transcriptPreview,
  resolveLinuxPasteKeys,
  pasteTranscript,
  validateOutput,
  defaultClipboardClearDelayMs,
  transcriptPreviewMaxLength,
} from "./output";
export type { RunCommand } from "./output";

export {
  captureWindow,
  focusMatches,
  windowClassName,
  activateWindow,
  windowsFocusGuardScript,
  activationFailureOutput,
} from "./window";
export type {
  WindowPlatform,
  WindowHandle,
  CaptureWindowOptions,
} from "./window";

export {
  createVoiceTray,
  withTrayState,
  trayIconPng,
  TRAY_ICON_BASE64,
  TRAY_STATES,
  TRAY_TOOLTIPS,
} from "./tray";
export type {
  VoiceTray,
  CreateVoiceTrayOptions,
  TrayState,
} from "./tray";

export {
  loadOptionalModule,
  importLocalModule,
  trustedAnchorRoots,
  trustedNodeModulesRoots,
} from "./optional";
export type { LoadOptionalModuleDependencies } from "./optional";

export {
  VOICE_WHISTLE_MODEL,
  verifyPackageIntegrity,
  assertWhistleModelIntegrity,
} from "./integrity-verify";
export { VOICE_OPTIONAL_PACKAGES } from "./integrity";
export type { VoicePackageIntegrity } from "./integrity";

export {
  TOOL_MANIFEST_VERSION,
  loadToolManifest,
  parseToolManifest,
  canonicalizeJsonSchema,
  firstSchemaDifference,
} from "./tools-manifest";
export type {
  ToolManifest,
  ManifestTool,
  JsonSchemaObject,
  JsonSchemaProperty,
  JsonSchemaPropertyType,
  ParseToolManifestOptions,
} from "./tools-manifest";

export {
  prepareVoiceTools,
  loadToolModules,
  createToolContext,
  createNeedleRuntime,
} from "./tools-runtime";
export type {
  VoiceToolPreparation,
  LoadedTool,
  LoadedToolSet,
  ToolDiagnostic,
  ToolExecutionContext,
  ToolExecute,
  NeedleRuntime,
} from "./tools-runtime";

export {
  createToolRoutingStage,
  validateToolArguments,
  serializeToolResult,
} from "./tools-routing";
export type {
  ToolRoutingStage,
  ToolRoutingDependencies,
  RoutingDecision,
  RoutingOutcome,
} from "./tools-routing";
