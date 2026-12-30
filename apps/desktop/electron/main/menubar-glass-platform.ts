export {
  POPOVER_GLASS_CORNER_RADIUS,
  POPOVER_GLASS_DISABLE_ENV,
  createMacWindowGlassBridge as createMacMenubarGlassBridge,
  currentSystemVersion,
  isMacOS26GlassVersion,
  parseMacWindowNumber,
  type MacWindowGlassBridge as MacMenubarGlassBridge,
  type WindowGlassBridgeOptions as MenubarGlassBridgeOptions,
  type WindowGlassNativeLibrary as MenubarGlassNativeLibrary,
} from "./floating-glass-window";
