// The behaviour of an "i" button, apart from the DOM so it can be tested.

export type Tip = { hover: boolean; focus: boolean; /** Opened by a press: stays when the pointer leaves. */ pinned: boolean };
export type TipEvent = "enter" | "leave" | "focus" | "blur" | "press" | "close";
export const CLOSED: Tip = { hover: false, focus: false, pinned: false };
export const isOpen = (t: Tip) => t.hover || t.focus || t.pinned;

export function nextTip(t: Tip, event: TipEvent): Tip {
  switch (event) {
    case "enter": return { ...t, hover: true };
    case "leave": return { ...t, hover: false };
    case "focus": return { ...t, focus: true };
    case "blur": return { ...t, focus: false, pinned: false };
    // The first press keeps what hover or focus opened; the second closes it.
    case "press": return t.pinned ? CLOSED : { ...t, pinned: true };
    case "close": return CLOSED;
  }
}

type Box = { left: number; top: number; bottom: number };
/** Under the button, above it when there is no room, and always in the window. */
export function tipPlace(button: Box, tip: { width: number; height: number }, view: { width: number; height: number }): { left: number; top: number } {
  const edge = 8, gap = 6;
  const inside = (at: number, size: number, room: number) => Math.max(edge, Math.min(at, room - size - edge));
  const below = button.bottom + gap, above = button.top - gap - tip.height;
  const top = below + tip.height + edge > view.height && above >= edge ? above : below;
  return { left: inside(button.left - edge, tip.width, view.width), top: inside(top, tip.height, view.height) };
}
