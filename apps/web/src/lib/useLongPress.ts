"use client";

import { useEffect, useRef } from "react";
import type React from "react";

/**
 * 14 déc. 2026 — press-and-hold on an element (mouse or finger) for `ms`
 * milliseconds. Used for the admin's hidden player mark: no visible button,
 * just holding a player's name.
 *
 * Returns a `bind(id)` factory so one hook serves a whole list. Moving the
 * pointer more than a few pixels (scrolling on a phone) cancels the press.
 * If the press fired, the click that follows the release is swallowed so
 * the element's normal tap action (e.g. revealing a role) doesn't also run.
 */
export function useLongPress(onLongPress: (id: string) => void, ms = 2000) {
  const timer = useRef<number | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const firedFor = useRef<string | null>(null);
  const callback = useRef(onLongPress);
  callback.current = onLongPress;

  function cancel() {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    origin.current = null;
  }

  useEffect(() => cancel, []);

  return function bind(id: string) {
    return {
      onPointerDown: (e: React.PointerEvent) => {
        if (e.button !== 0) return;
        cancel();
        firedFor.current = null;
        origin.current = { x: e.clientX, y: e.clientY };
        timer.current = window.setTimeout(() => {
          timer.current = null;
          firedFor.current = id;
          navigator.vibrate?.(15);
          callback.current(id);
        }, ms);
      },
      onPointerMove: (e: React.PointerEvent) => {
        const o = origin.current;
        if (o && Math.hypot(e.clientX - o.x, e.clientY - o.y) > 10) cancel();
      },
      onPointerUp: cancel,
      onPointerLeave: cancel,
      onPointerCancel: cancel,
      // Phones open a context menu / text-selection callout on long-press.
      onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
      onClickCapture: (e: React.MouseEvent) => {
        if (firedFor.current === id) {
          firedFor.current = null;
          e.preventDefault();
          e.stopPropagation();
        }
      },
      style: { WebkitTouchCallout: "none", WebkitUserSelect: "none", userSelect: "none" } as React.CSSProperties,
    };
  };
}
