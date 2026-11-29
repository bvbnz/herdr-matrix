// Text typed into an agent's terminal with `hc send`.
//
// Everything that sends text to an agent goes through `sendText`, for two
// reasons. Text can come from other people (a pull request comment, a CI
// job's name, a Telegram message), and a control character in it could end
// the paste early or press a key in the terminal, so control characters are
// taken out; tabs and new lines stay. And `--` goes before the address, so
// text that starts with "-" (a markdown bullet) is sent as text and never
// read as an option.

import { hc } from "herdr";

/** Text with control characters taken out, except tabs and new lines. */
export function cleanText(text) {
  return String(text ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

/** Sends text to the terminal at `address`. `force` types it even while the program is blocked. */
export function sendText(address, text, { force = false } = {}) {
  return hc(["send", ...(force ? ["--force"] : []), "--", String(address), cleanText(text)]);
}
