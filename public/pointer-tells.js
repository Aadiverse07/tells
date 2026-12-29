// Two readings of a pointer event that a person's own hardware does not produce, counted
// as the events arrive so the evidence is two small numbers and no event log.
//
// twist: the Claude in Chrome extension stamps twist=217 on the pointer events it dispatches in
// some states. A trusted mouse event never carries a twist (a pen can, a mouse cannot).
//
// zero pressure: raw CDP Input.dispatchMouseEvent without a force value yields a trusted
// pointerdown with pointerType mouse and pressure 0. A real mouse or trackpad in Chromium
// reports 0.5 on a press (measured on Chrome 159: CDP 0, xdotool 0.5). Only button 0 with the
// primary button down is read, and only on a pointerdown, so a pen (pressure varies), touch,
// keyboard activation (pointerType is empty or the event is a click, not a pointerdown) and a
// hover (no button down) are left alone. The Worker applies the Chromium gate, because Firefox
// and Safari report other values.

export const POINTER_COUNT_CAP = 50;

export function createPointerTells() {
  return { twist: 0, zeroPressureDown: 0 };
}

export function countPointerTell(tells, event) {
  if (!tells || !event || event.isTrusted !== true || event.pointerType !== "mouse") return;
  if (Number.isFinite(event.twist) && event.twist !== 0 && tells.twist < POINTER_COUNT_CAP) tells.twist += 1;
  if (event.type === "pointerdown" && event.button === 0 && (event.buttons & 1) === 1 &&
      event.pressure === 0 && tells.zeroPressureDown < POINTER_COUNT_CAP) {
    tells.zeroPressureDown += 1;
  }
}

// The Worker's side. A Chromium browser by its user agent: Chrome, Edge, Opera, Brave and Chromium
// all carry "Chrome/". Firefox, Safari and Chrome on iOS (CriOS, a WebKit shell) do not.
export function isChromium(userAgent) {
  const ua = String(userAgent || "");
  return /Chrome\/\d/.test(ua) && !/\b(?:Firefox|FxiOS|CriOS)\b/.test(ua);
}

export function classifyPointerTells(pointer, userAgent) {
  const count = (value) => (Number.isInteger(value) && value > 0 ? Math.min(value, POINTER_COUNT_CAP) : 0);
  const twist = count(pointer?.twist);
  const zeroPressureDown = isChromium(userAgent) ? count(pointer?.zeroPressureDown) : 0;
  if (!twist && !zeroPressureDown) return null;
  return { twist, zeroPressureDown };
}
