// Presenter mode: for recording or sharing your screen without showing your
// other work. The command matrix.present adds the space on screen to the
// spaces shown, and matrix.present-off shows every space again.
//
// While it is on, the spaces list, the agents list, the HUD's "needs you" tag,
// the CI panel's background work, the Revive panel and the toasts show only
// those spaces. The Limits panel hides your account's name, email address and
// other accounts, and the Plan panel hides your other plan files. The Remote
// panel still shows your machines, skills and mods, and the Editor still lists
// every file the followed agent read.

import { shared, setShared, agents, panes, spaces } from "herdr";

/** The IDs of the spaces shown while presenting, or null when presenter mode is off. */
export function presenting() {
  const list = shared("matrix.present");
  return Array.isArray(list) && list.length ? list : null;
}

/** True when the space with this ID may be shown. */
export function shownSpace(id) {
  const list = presenting();
  return !list || list.includes(id);
}

/** The space a terminal is in, from the agents list or its pane's tab. */
function spaceOf(address) {
  const a = agents().find((x) => x.address === address);
  if (a?.space) return a.space;
  const tab = panes().find((p) => p.terminal === address)?.tab;
  return tab ? spaces().find((s) => (s.tabs ?? []).some((t) => t.id === tab))?.id ?? null : null;
}

/** True when the terminal at this address may be shown. Unknown terminals are hidden while presenting. */
export function shownTerminal(address) {
  if (!presenting()) return true;
  const space = address ? spaceOf(address) : null;
  return Boolean(space) && shownSpace(space);
}

/** Adds a space to the spaces shown, or takes it out if it is there. */
export function togglePresent(spaceId) {
  if (!spaceId) return;
  const list = presenting() ?? [];
  const next = list.includes(spaceId) ? list.filter((id) => id !== spaceId) : [...list, spaceId];
  setShared("matrix.present", next.length ? next : null);
}

export function presentOff() {
  setShared("matrix.present", null);
}
