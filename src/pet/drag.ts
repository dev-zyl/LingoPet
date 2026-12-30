import {
  currentMonitor, cursorPosition, LogicalPosition, monitorFromPoint, PhysicalPosition, primaryMonitor,
} from "@tauri-apps/api/window";

type DesktopPoint = LogicalPosition | PhysicalPosition;
let primaryScale = 1;
let scaleExpiresAt = 0;

// Tao on macOS reports the cursor in primary-display pixels, while window
// positions use the window's own scale. AppKit screen points span both displays.
export async function desktopCursor(macOS: boolean): Promise<DesktopPoint> {
  const cursor = await cursorPosition();
  if (!macOS) return cursor;
  if (Date.now() >= scaleExpiresAt) {
    primaryScale = (await primaryMonitor())?.scaleFactor ?? window.devicePixelRatio;
    scaleExpiresAt = Date.now() + 3000;
  }
  return cursor.toLogical(primaryScale);
}

export async function windowCursor(macOS: boolean): Promise<PhysicalPosition> {
  const cursor = await desktopCursor(macOS);
  return cursor.type === "Logical" ? cursor.toPhysical(window.devicePixelRatio) : cursor;
}

// The grab point comes from clientX/clientY in the borderless WebView.
export function dragPosition(cursor: DesktopPoint, grabX: number, grabY: number, scale: number): DesktopPoint {
  if (cursor.type === "Logical") {
    return new LogicalPosition(cursor.x - grabX, cursor.y - grabY);
  }
  return new PhysicalPosition(Math.round(cursor.x - grabX * scale), Math.round(cursor.y - grabY * scale));
}

export async function dropTarget(macOS: boolean, grabX: number, grabY: number) {
  const cursor = await desktopCursor(macOS);
  // The transparent window can still mostly cover the old display at a seam.
  const monitor = await monitorFromPoint(cursor.x, cursor.y) ?? await currentMonitor();
  if (!monitor) return null;
  const origin = dragPosition(cursor, grabX, grabY, monitor.scaleFactor);
  const position = origin.type === "Logical" ? origin.toPhysical(monitor.scaleFactor) : origin;
  return { monitor, position };
}
