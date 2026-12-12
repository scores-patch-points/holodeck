// holodeck-connect.js — one invite, every offline-friendly transport at once.
//
// A thin bundle over holodeck-share.js: the owner mints ONCE, and this module
// renders that same door code through every channel that works without the
// two devices being online together — QR, NFC tag, ultrasonic chirp, BLE,
// Wi-Fi join + LAN link, and a short temporary link / copy text for SMS,
// paper, or dictation. The receiver tries all at once; whichever lands first
// yields the same 5-character code into the same PIN gate.
//
// SECURITY ORDER, same as holodeck-share.js: every transport below carries
// only the 5-character door alias code (or the invite link that holds exactly
// it). NOTHING here carries a device key or a 6-digit pairing code. Joining
// still needs the owner to TYPE the invitee's six digits (confirm) and the
// invitee to TYPE the owner's (trustOwner). A transport is delivery, never
// trust.
//
// PURE: no I/O, no DOM, no audio, no radio. Feature checks and radio I/O
// read globals through injection so tests run in Node.

import { validCode, parseInvite, inviteLink } from './holodeck-share.js';
import { qrSvg } from './holodeck-qr.js';

export const BUNDLE_VERSION = 1;

export const WORDS = Object.freeze({
  pin: 'Every way below asks first. Nothing is shared until the owner types the six digits the other person reads out — and they type the owner\u2019s six digits back.',
  bearer: 'The QR, the tap, the chirp, the Bluetooth row, the Wi-Fi card and the link all open the same door knock. Whoever opens one first and is confirmed is let in — send them as you would a key, and watch the people list.',
  nfc: 'Tap writes the same invite link onto an NFC tag (or reads it back on Android Chrome). Laptops have no NFC reader: the tag is a sticker on the laptop, read by the phone.',
  audio: 'The chirp carries only the 5-character code over speaker and mic — same room only. Anyone can hear it, so it still needs the six digits.',
  ble: 'Bluetooth carries only the same 5 characters over a GATT characteristic. Web browsers can READ it (laptop scans); only a native helper or BLE tag can ADVERTISE it. Still needs the six digits.',
  wifi: 'Wi-Fi is two cards: one QR joins the network, one link opens the invite on the LAN. Neither carries keys — they get the phone close enough for the same code + PIN.',
  offline: 'The link is single-use and expires. Copy it onto paper, SMS, or any offline channel; after it is used or expires it opens nothing.',
});

const clean = (s) => String(s == null ? '' : s).trim();

// ---------------------------------------------------------------- chirp (ultrasonic payload)
//
// The fast path: 5 characters, no URL. A ggWave / FSK loop plays this text;
// the listener decodes to the same code the QR holds. Framing (start/stop,
// checksums on the wire) belongs to the modem, not this string.

/** The text to chirp for a door code: the code itself, lowercased. */
export function encodeChirp(code) {
  const c = clean(code).toLowerCase();
  if (!validCode(c)) throw new Error('encodeChirp needs a 5-character door code');
  return c;
}

/** Pull a door code out of chirped text (tolerates modem framing noise). Null when absent. */
export function decodeChirp(text) {
  const s = clean(text).toLowerCase();
  if (!s) return null;
  if (validCode(s)) return s;
  // a ggWave frame may arrive with markers / whitespace: scan for a 5-char run in the alphabet
  const m = s.match(/[abcdefghijkmnpqrstuvwxyz23456789]{5}/);
  if (m && validCode(m[0])) {
    // accept only when the run stands alone enough to not be a slice of a longer secret
    const i = m.index;
    const before = s[i - 1], after = s[i + 5];
    const isAlpha = (ch) => ch && /[a-z0-9]/.test(ch);
    if (!isAlpha(before) && !isAlpha(after)) return m[0];
  }
  return parseInvite(s);
}

/** Accept anything a transport hands over: link, fragment, bare code, chirp text. */
export function parseAny(input) {
  const s = clean(input);
  if (!s) return null;
  return parseInvite(s) || decodeChirp(s);
}

// ---------------------------------------------------------------- NFC

/** NDEF records to write for this invite: one URL record, the same link the QR holds. */
export function ndefRecords(link) {
  if (!link) throw new Error('ndefRecords needs the invite link');
  return [{ recordType: 'url', data: String(link) }];
}

/** True when this browser can tap (Android Chrome with Web NFC). Injected for tests. */
export function canNfc(env = globalThis) {
  try { return typeof env !== 'undefined' && 'NDEFReader' in env; } catch { return false; }
}

// ---------------------------------------------------------------- share / offline channels

export function smsLink({ link, code }) {
  return `sms:?body=${encodeURIComponent(shareText({ link, code }))}`;
}

export function mailtoLink({ link, code }) {
  return `mailto:?subject=${encodeURIComponent('Join my workspace')}&body=${encodeURIComponent(shareText({ link, code }))}`;
}

export function shareText({ link, code }) {
  return `Join my workspace: ${link} (code ${code}). It expires and works once — then read me your six digits.`;
}

/** What this browser can do, without throwing in Node. Injected for tests.
 *  env-only radios stay here; wifi/lan need the bundle (no network, no card). */
export function capabilities(env = globalThis, bundle = null) {
  let share = false, clipboard = false, audio = false, ble = false, scan = false;
  try { share = !!(env && env.navigator && typeof env.navigator.share === 'function'); } catch { /* no */ }
  try { clipboard = !!(env && env.navigator && env.navigator.clipboard && typeof env.navigator.clipboard.writeText === 'function'); } catch { /* no */ }
  try { audio = !!((env && (env.AudioContext || env.webkitAudioContext)) || typeof AudioContext !== 'undefined'); } catch { /* no */ }
  try { ble = !!(env && env.navigator && env.navigator.bluetooth && typeof env.navigator.bluetooth.requestDevice === 'function'); } catch { /* no */ }
  try { scan = !!((env && env.BarcodeDetector) || typeof BarcodeDetector !== 'undefined'); } catch { /* no */ }
  return Object.freeze({
    qr: true, copy: true, manual: true, link: true,
    wifiQr: !!(bundle && bundle.wifi), lan: !!(bundle && bundle.lan),
    nfc: canNfc(env), audio, ble, scan, share, clipboard,
  });
}

/** Short label per transport for the panel. */
export const LABELS = Object.freeze({
  qr: 'Show QR', chirp: 'Play chirp', nfc: 'Tap tag', ble: 'Bluetooth',
  wifi: 'Join Wi-Fi', lan: 'Open on LAN', link: 'Copy link', copy: 'Copy text',
  share: 'Share…', manual: 'Type code',
  scan: 'Scan QR', listen: 'Listen', read: 'Read tag',
});

/**
 * Owner side: the transports to actually SHOW, in order — dead simple means
 * no dead buttons. A card appears only when this browser can do it AND the
 * bundle carries it. Everything shown decodes to the same code + same PIN.
 */
export function offered(bundle, env = globalThis) {
  if (!bundle || !validCode(bundle.code)) return Object.freeze(['link', 'manual']);
  const c = capabilities(env, bundle);
  const out = ['qr'];
  if (c.audio) out.push('chirp');
  if (c.nfc) out.push('nfc');
  if (c.ble) out.push('ble');
  if (c.wifiQr) out.push('wifi');
  if (c.lan) out.push('lan');
  out.push('link', 'copy');
  if (c.share) out.push('share');
  out.push('manual');
  return Object.freeze(out);
}

/**
 * Joiner side: the ways to TAKE an invite here, in order. Same honesty rule:
 * camera, mic, NFC reader and Bluetooth appear only when present; typing
 * the code always works.
 */
export function offeredJoin(env = globalThis) {
  const c = capabilities(env);
  const out = [];
  if (c.scan) out.push('scan');
  if (c.nfc) out.push('read');
  if (c.audio) out.push('listen');
  if (c.ble) out.push('ble');
  out.push('link', 'manual');
  return Object.freeze(out);
}

// ---------------------------------------------------------------- Bluetooth LE (Web Bluetooth, central only)
//
// The web can READ a GATT characteristic, not advertise one. So the bundle
// defines the row and the bytes; a native helper, a BLE tag, or a second
// laptop-side helper advertises them, and any laptop/phone browser reads them.
// Payload is the same 5 characters, UTF-8, nothing else.

export const BLE_SERVICE_UUID = '7e9a1b2c-3d4e-4f50-a6b7-8c9d0e1f2a3b';
export const BLE_CODE_CHAR_UUID = '7e9a1b2c-3d4e-4f50-a6b7-8c9d0e1f2a3c';

/** 5 UTF-8 bytes for the code characteristic. */
export function encodeBle(code) {
  const c = clean(code).toLowerCase();
  if (!validCode(c)) throw new Error('encodeBle needs a 5-character door code');
  return new TextEncoder().encode(c);
}

/** Bytes (or text) back to a door code. Null when absent. */
export function decodeBle(input) {
  try {
    const s = typeof input === 'string' ? clean(input).toLowerCase()
      : new TextDecoder().decode(input instanceof Uint8Array ? input : new Uint8Array(input || []));
    return parseAny(s);
  } catch { return null; }
}

/**
 * Read one code over Web Bluetooth. `bt` is navigator.bluetooth (injected).
 * Throws a typed gap (not a pairing) when the radio is missing or cancelled.
 */
export async function readCodeOverBle({ bt, service = BLE_SERVICE_UUID, char = BLE_CODE_CHAR_UUID } = {}) {
  if (!bt || typeof bt.requestDevice !== 'function') throw Object.assign(new Error('this browser cannot scan Bluetooth'), { gap: true, kind: 'no-ble' });
  const device = await bt.requestDevice({ filters: [{ services: [service] }] });
  const server = await device.gatt.connect();
  const svc = await server.getPrimaryService(service);
  const ch = await svc.getCharacteristic(char);
  const value = await ch.readValue();
  const bytes = value instanceof DataView
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value && value.buffer ? value.buffer : value);
  const code = decodeBle(bytes);
  try { device.gatt.disconnect(); } catch { /* best effort */ }
  if (!code) throw Object.assign(new Error('that Bluetooth row holds no invite code'), { gap: true, kind: 'ble-no-code' });
  return code;
}

// ---------------------------------------------------------------- Wi-Fi join + LAN link
//
// The web cannot list networks or publish mDNS. What it CAN do: show a
// camera-joinable Wi-Fi QR and a LAN URL holding the same #join= code.
// Phone joins the network, opens the LAN link, types the PIN — same gate.

const wifiEsc = (s) => String(s == null ? '' : s).replace(/([\\;,":])/g, '\\$1');

/** `WIFI:T:WPA;S:<ssid>;P:<pass>;;` for the camera. Never carries keys — network only. */
export function wifiQrText({ ssid, password = '', auth = 'WPA' } = {}) {
  if (!clean(ssid)) throw new Error('wifiQrText needs an ssid');
  const t = /^(WPA|WEP|nopass)$/i.test(String(auth || '')) ? String(auth).toUpperCase() : 'WPA';
  if (t === 'nopass') return `WIFI:T:nopass;S:${wifiEsc(ssid)};;`;
  return `WIFI:T:${t};S:${wifiEsc(ssid)};P:${wifiEsc(password)};;`;
}

/** LAN URL holding the same code (http://laptop:port/...#join=abcde). Null when absent. */
export function lanInviteLink({ lanUrl, code }) {
  const c = clean(code).toLowerCase();
  if (!validCode(c) || !clean(lanUrl)) return null;
  return inviteLink({ base: clean(lanUrl), code: c });
}

// ---------------------------------------------------------------- the bundle

function expiryWords(exp, now) {
  const ms = Number(exp) - Number(now);
  if (!Number.isFinite(ms)) return 'until used';
  if (ms <= 0) return 'expired';
  const h = Math.floor(ms / 3600000);
  if (h < 1) return `in ${Math.max(1, Math.round(ms / 60000))} min`;
  if (h < 48) return `in ${h} h`;
  return `in ${Math.round(h / 24)} days`;
}

/**
 * Every transport for one minted invite, at once.
 *   mint: { code, link, door?, exp?, role? } from share.mintInvite (link may be rebuilt from base)
 *   opts: { base, qrScale, now, wifi: {ssid,password,auth}?, lanUrl? }
 *     — wifi/lan are OPTIONAL extras for the same-room case; when absent the
 *     bundle still carries QR + NFC + chirp + BLE + link + manual.
 * Never includes device keys or pairing digits. PIN stays typed, both sides.
 */
export function describeBundle(mint, opts = {}) {
  if (!mint || !validCode(mint.code)) throw new Error('describeBundle needs the minted invite (code)');
  const code = mint.code.toLowerCase();
  const link = mint.link || (opts.base ? inviteLink({ base: opts.base, code }) : '');
  if (!link) throw new Error('describeBundle needs the invite link (or a base to rebuild it)');
  const now = typeof opts.now === 'function' ? opts.now() : Date.now();
  const exp = mint.exp ?? null;
  const wifi = opts.wifi && clean(opts.wifi.ssid) ? Object.freeze({
    ssid: clean(opts.wifi.ssid),
    qr: wifiQrText(opts.wifi),
  }) : null;
  const lan = clean(opts.lanUrl) ? lanInviteLink({ lanUrl: clean(opts.lanUrl), code }) : null;
  const bundle = {
    v: BUNDLE_VERSION,
    code,
    link,
    exp,
    expires: exp ? expiryWords(exp, now) : 'until used',
    role: mint.role || 'editor',
    pinRequired: true,
    qr: qrSvg(link, { scale: opts.qrScale || 6 }),
    lanQr: lan ? qrSvg(lan, { scale: opts.qrScale || 6 }) : null,
    nfc: ndefRecords(link),
    chirp: encodeChirp(code),
    ble: Object.freeze({ service: BLE_SERVICE_UUID, char: BLE_CODE_CHAR_UUID, bytes: Array.from(encodeBle(code)) }),
    wifi,
    lan,
    copyText: shareText({ link, code }),
    manual: code,
  };
  return Object.freeze(bundle);
}
