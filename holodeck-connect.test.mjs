// holodeck-connect.test.mjs — one invite, every transport, same PIN gate.
// Every channel must decode to the SAME door code, and none may carry keys.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validCode, parseInvite } from './holodeck-share.js';
import { qrMatrix } from './holodeck-qr.js';
import {
  describeBundle, parseAny, encodeChirp, decodeChirp, ndefRecords,
  encodeBle, decodeBle, BLE_SERVICE_UUID, BLE_CODE_CHAR_UUID,
  wifiQrText, lanInviteLink, capabilities, offered, offeredJoin, LABELS,
  shareText, smsLink, mailtoLink, WORDS,
} from './holodeck-connect.js';
import { createFakeServer, fakeAttach } from './holodeck-fake-matrix.js';
import { makeShare } from './holodeck-share.js';

const BASE = 'https://example.test/holodeck/';

const mint = { code: 'abcde', link: 'https://example.test/holodeck/#join=abcde', exp: Date.now() + 3600000, role: 'editor' };

test('all transports decode to the same code', () => {
  const b = describeBundle(mint);
  assert.equal(b.pinRequired, true);
  assert.equal(parseInvite(b.link), 'abcde');
  assert.equal(parseAny(b.chirp), 'abcde');
  assert.equal(decodeChirp('~~' + b.chirp + '~~'), 'abcde');
  assert.equal(decodeBle(new Uint8Array(b.ble.bytes)), 'abcde');
  assert.equal(decodeBle(b.code), 'abcde');
  assert.equal(parseAny(b.copyText.match(/#join=\w+/)?.[0] || b.link), 'abcde');
  assert.equal(b.manual, 'abcde');
  assert.equal(b.ble.service, BLE_SERVICE_UUID);
  assert.equal(b.ble.char, BLE_CODE_CHAR_UUID);
});

test('the QR holds the link (matrix builds) and NFC holds the same link', () => {
  const b = describeBundle(mint);
  assert.ok(b.qr.startsWith('<svg'));
  assert.doesNotThrow(() => qrMatrix(b.link));
  assert.deepEqual(ndefRecords(b.link), [{ recordType: 'url', data: b.link }]);
});

test('wifi + lan are same-code extras, never keys', () => {
  const b = describeBundle(mint, { wifi: { ssid: 'Fold Room', password: 'p;ass' }, lanUrl: 'http://192.168.1.5:8813/' });
  assert.ok(b.wifi.qr.startsWith('WIFI:'));
  assert.ok(b.wifi.qr.includes('Fold Room'));
  assert.equal(lanInviteLink({ lanUrl: 'http://192.168.1.5:8813/', code: 'abcde' }), 'http://192.168.1.5:8813/#join=abcde');
  assert.equal(parseAny(b.lan), 'abcde');
  assert.doesNotThrow(() => qrMatrix(b.lan));
  const plain = describeBundle(mint);
  assert.equal(plain.wifi, null);
  assert.equal(plain.lan, null);
  assert.throws(() => wifiQrText({ ssid: '' }));
});

test('no transport carries pairing digits or keys', () => {
  const b = describeBundle(mint);
  assert.ok(!('pairing' in b) && !('myCode' in b) && !('ed25519' in b));
  const hay = JSON.stringify({ ...b, qr: 'svg' });
  assert.ok(!/ed25519|deviceId|private/i.test(hay));
  assert.match(WORDS.pin, /six digits/);
  assert.match(b.copyText, /six digits/);
});

test('chirp / ble reject garbage, accept noise', () => {
  assert.equal(decodeChirp(''), null);
  assert.equal(decodeChirp('hello world'), null);
  assert.equal(decodeBle(new Uint8Array([1, 2, 3])), null);
  assert.throws(() => encodeChirp('toolong'));
  assert.throws(() => encodeBle('??'));
  assert.equal(parseAny(''), null);
  assert.equal(parseAny('  ABCDE '), 'abcde');
});

test('dead simple: a bare browser is shown only what always works', () => {
  const b = describeBundle(mint);
  assert.deepEqual(offered(b, {}), ['qr', 'link', 'copy', 'manual']);
  assert.deepEqual(offered(null, {}), ['link', 'manual']);
  assert.deepEqual(offeredJoin({}), ['link', 'manual']);
  // no wifi/lan cards without wifi/lan data — never advertise what is absent
  assert.ok(!offered(b, {}).includes('wifi') && !offered(b, {}).includes('lan'));
  assert.equal(capabilities({}).wifiQr, false);
  assert.equal(capabilities({}).lan, false);
});

test('dead simple: a full room shows every card, and every card has a label', () => {
  const rich = {
    navigator: { share() {}, bluetooth: { requestDevice() {} }, clipboard: { writeText() {} } },
    NDEFReader: function () {}, AudioContext: function () {}, BarcodeDetector: function () {},
  };
  const b = describeBundle(mint, { wifi: { ssid: 'Room' }, lanUrl: 'http://192.168.1.5:8813/' });
  const o = offered(b, rich);
  for (const id of ['qr', 'chirp', 'nfc', 'ble', 'wifi', 'lan', 'link', 'copy', 'share', 'manual']) assert.ok(o.includes(id), id);
  assert.ok(offeredJoin(rich).includes('scan'));
  for (const id of o) assert.ok(LABELS[id], `label for ${id}`);
});

test('end to end: every carrier knocks on the same door, the typed PIN lets one device in', async () => {
  const server = createFakeServer({ name: 'test.local' });
  const owner = makeShare({ mx: server.client('@owner:test.local', { crossSigned: true }), attach: fakeAttach });
  const alice = makeShare({ mx: server.client('@alice:test.local', { crossSigned: true }), attach: fakeAttach });
  const repo = await owner.createRepo({ title: 't' });
  const m = await owner.mintInvite(repo, { base: BASE });
  const b = describeBundle(m);
  const carriers = [b.chirp, new TextDecoder().decode(new Uint8Array(b.ble.bytes)), b.link, b.manual];
  const reds = [];
  for (const c of carriers) reds.push(await alice.redeem({ input: parseAny(c) }));
  assert.ok(reds.every((r) => /^\d{6}$/.test(r.myCode)));
  assert.ok(reds.every((r) => r.myCode === reds[0].myCode), 'one device, one PIN, however it knocked');
  const conf = await owner.confirm(repo, { door: m.door, entered: reds[0].myCode });
  assert.equal(conf.user, '@alice:test.local');
  const acc = await alice.acceptGrant({ door: reds[0].door, ownerCode: reds[0].ownerCodes[0].code });
  assert.equal(acc.repo.role, 'editor');
});
test('capabilities never throw and name every channel', () => {
  const c = capabilities({});
  for (const k of ['qr', 'copy', 'manual', 'link', 'wifiQr', 'lan', 'nfc', 'audio', 'ble', 'scan', 'share', 'clipboard']) assert.ok(k in c);
  assert.equal(capabilities({ navigator: { bluetooth: { requestDevice() {} } } }).ble, true);
  assert.equal(capabilities({ NDEFReader: function () {} }).nfc, true);
  assert.ok(smsLink({ link: mint.link, code: 'abcde' }).startsWith('sms:'));
  assert.ok(mailtoLink({ link: mint.link, code: 'abcde' }).startsWith('mailto:'));
  assert.ok(shareText({ link: mint.link, code: 'abcde' }).includes('abcde'));
  assert.ok(validCode('abcde'));
});
