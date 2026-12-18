export const PUSH_SPLIT_MIN_WINDOW_WIDTH = 1600;
export const CHAT_MIN_SAFE_WIDTH = 560;
export const SIDEBAR_WIDTH_REM = 17;
export const WORKBENCH_WIDTH_REM = 32;

/**
 * V12.2-01: Only push-split on ultra-wide viewports (>=1600px) where
 * leaving the right workbench expanded still keeps >=560px for the chat pane.
 */
export function shouldUseWorkbenchPushSplit(
  viewportWidth: number,
  sidebarCollapsed: boolean,
  rootFontSizePx = 14,
): boolean {
  if (!Number.isFinite(viewportWidth) || viewportWidth < PUSH_SPLIT_MIN_WINDOW_WIDTH) {
    return false;
  }
  const safeFont = Number.isFinite(rootFontSizePx) && rootFontSizePx > 0 ? rootFontSizePx : 14;
  const sidebarPx = sidebarCollapsed ? 0 : SIDEBAR_WIDTH_REM * safeFont;
  const workbenchPx = WORKBENCH_WIDTH_REM * safeFont;
  const remainingChatPx = viewportWidth - sidebarPx - workbenchPx;
  return remainingChatPx >= CHAT_MIN_SAFE_WIDTH;
}
