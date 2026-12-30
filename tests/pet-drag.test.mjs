import assert from "node:assert/strict";
import test from "node:test";
import { LogicalPosition, PhysicalPosition } from "@tauri-apps/api/window";
import { desktopCursor, dragPosition, dropTarget, windowCursor } from "../src/pet/drag.ts";

function display(x, y, scaleFactor) {
  const position = { x, y };
  const size = { width: 1920 * scaleFactor, height: 1080 * scaleFactor };
  return { position, size, scaleFactor, workArea: { position, size } };
}

function mockDesktop(t, devicePixelRatio, commands) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const invoke = async (command, args) => {
    const method = command.replace("plugin:window|", "");
    assert.ok(method in commands, `Unexpected window command: ${method}`);
    return commands[method](args);
  };
  Object.defineProperty(globalThis, "window", {
    configurable: true, value: { devicePixelRatio, __TAURI_INTERNALS__: { invoke } },
  });
  t.after(() => original ? Object.defineProperty(globalThis, "window", original) : delete globalThis.window);
}

test("drag follows the pointer beyond every edge without reading the starting monitor", async t => {
  let point;
  mockDesktop(t, 1, { cursor_position: () => point });
  for (const [x, y] of [[2400, 540], [-720, 540], [960, -480], [960, 1600]]) {
    point = { x, y };
    const cursor = await desktopCursor(false);
    assert.deepEqual(dragPosition(cursor, 270, 240, 1), new PhysicalPosition(x - 270, y - 240));
  }
});

test("release at a seam uses the display under the cursor and its DPI", async t => {
  mockDesktop(t, 1, {
    cursor_position: () => ({ x: 1921, y: 600 }),
    monitor_from_point: point => {
      assert.deepEqual(point, { x: 1921, y: 600 });
      return display(1920, 0, 1.5);
    },
  });
  const target = await dropTarget(false, 270, 240);
  assert.equal(target.monitor.position.x, 1920);
  assert.deepEqual(target.position, new PhysicalPosition(1516, 240));
});

test("macOS uses screen points between Retina and 1x displays, including hit testing after release", async t => {
  const retina = display(0, 0, 2);
  const external = display(-1920, -180, 1);
  let cursor = { x: -1200, y: 540 };
  mockDesktop(t, 2, {
    cursor_position: () => cursor,
    primary_monitor: () => retina,
    monitor_from_point: ({ x, y }) => {
      assert.equal(x, cursor.x / 2);
      assert.equal(y, cursor.y / 2);
      return x < 0 ? external : retina;
    },
  });
  assert.deepEqual(dragPosition(await desktopCursor(true), 270, 240, 2), new LogicalPosition(-870, 30));
  const left = await dropTarget(true, 270, 240);
  assert.deepEqual(left.position, new PhysicalPosition(-870, 30));
  window.devicePixelRatio = 1;
  assert.deepEqual(await windowCursor(true), new PhysicalPosition(-600, 270));
  cursor = { x: 1600, y: 960 };
  const right = await dropTarget(true, 270, 240);
  assert.deepEqual(right.position, new PhysicalPosition(1060, 480));
});

test("missing monitor at the pointer falls back to the window's current display", async t => {
  mockDesktop(t, 1, {
    cursor_position: () => ({ x: -1, y: -1 }),
    monitor_from_point: () => null,
    current_monitor: () => display(0, 0, 1),
  });
  const target = await dropTarget(false, 270, 240);
  assert.equal(target.monitor.position.x, 0);
});
