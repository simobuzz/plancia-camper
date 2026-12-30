/* Collegamento Bluetooth diretto al riscaldatore (famiglia AirHeaterBLE: Vevor, BYD-...).
   Adattato da https://github.com/zenfortv/diesel-heater-ble
   Copyright (c) 2026 zenfortv and contributors - licenza MIT, testo in LICENZE.txt

   Comando: AA 55 <pin/100> <pin%100> <cmd> <arg basso> <arg alto> <somma dei byte 2-6>
   cmd: 1 stato, 2 modalità (1 potenza, 2 temperatura), 3 accensione, 4 potenza o temperatura
   Risposte: AA55 da 18/20 byte, AA66 da 20 byte, oppure 48 byte cifrati XOR "password". */
(() => {
const SERVICES = [0xffe0, 0xfff0], CHAR = {0xffe0: 0xffe1, 0xfff0: 0xfff1};
const KEY = [112, 97, 115, 115, 119, 111, 114, 100];
const s16 = v => v > 32767 ? v - 65536 : v;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sleep = ms => new Promise(r => setTimeout(r, ms));

function packet(pin, cmd, arg) {
  const p = [0xAA, 0x55, Math.floor(pin / 100), pin % 100, cmd, arg & 255, (arg >> 8) & 255, 0];
  p[7] = (p[2] + p[3] + p[4] + p[5] + p[6]) & 255;
  return Uint8Array.from(p);
}
function parseRaw(b) {
  if (b.length < 17) return null;
  const h = b[0] << 8 | b[1];
  if (h === 0xAA55 && (b.length === 18 || b.length === 20)) {
    const s = {step: b[5], mode: b[8], error: b[4]};
    if (s.mode === 1) s.level = b[9];
    else if (s.mode === 2) { s.target = b[9]; s.level = b[10] + 1; }
    else if (s.mode === 0) s.level = b[10] + 1;
    s.v = (256 * b[12] + b[11]) / 10;
    s.case = s16(256 * b[14] + b[13]);
    s.room = s16(256 * b[16] + b[15]);
    return s;
  }
  if (h === 0xAA66 && b.length === 20) {
    const s = {step: b[5], mode: b[8], error: b[17]};
    if (s.mode === 1) s.level = clamp(b[9], 1, 10);
    else if (s.mode === 2) { s.target = clamp(b[9], 8, 36); s.level = clamp(b[10] + 1, 1, 10); }
    else if (s.mode === 0) s.level = clamp(b[10] + 1, 1, 10);
    s.v = (b[11] | b[12] << 8) / 10;
    const c = b[13] | b[14] << 8;
    s.case = c > 350 ? c / 10 : c;
    s.room = s16(256 * b[16] + b[15]);
    return s;
  }
  if (b.length === 48) {
    const d = b.map((v, i) => v ^ KEY[i % 8]), ih = d[0] << 8 | d[1];
    if (ih !== 0xAA55 && ih !== 0xAA66) return null;
    const e66 = ih === 0xAA66, f = e66 && d[27] === 1;
    return {step: d[5], mode: d[8], error: e66 ? d[35] : d[4], level: clamp(d[10], 1, 10),
      target: clamp(f ? Math.round((d[9] - 32) * 5 / 9) : d[9], 8, 36), fahrenheit: f,
      maxLevel: d[44] === 6 ? 5 : d[17] === 0xF0 ? 4 : 10,
      v: (256 * d[11] + d[12]) / 10, case: s16(256 * d[13] + d[14]), room: s16(256 * d[32] + d[33]) / 10};
  }
  return null;
}
// alcuni riscaldatori spenti mandano 0 V e 0 °C: senza tensione le letture non sono valide
function parse(b) {
  const s = parseRaw(b);
  if (s && !(s.v >= 1)) s.v = s.case = s.room = null;
  return s;
}

class Heater {
  constructor(onUpdate, getPin) {
    Object.assign(this, {onUpdate, getPin, s: null, at: 0, status: 'idle', name: '', dev: null, ch: null, want: false, q: Promise.resolve(), pending: 0, got: null});
    this.onLost = () => { this.ch = null; this.s = null; clearInterval(this.timer); if (this.want) { this.set('lost'); this.retry(); } };
    this.onData = e => { const v = e.target.value, p = parse(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)); if (!p) return; this.s = p; this.at = Date.now(); if (this.got) this.got(); this.onUpdate(); };
  }
  set(st) { this.status = st; this.onUpdate(); }
  get fresh() { return this.status === 'on' && !!this.s && Date.now() - this.at < 15000; }
  async choose() {
    const d = await navigator.bluetooth.requestDevice({filters: [{namePrefix: 'BYD'}, {namePrefix: 'AirHeater'}, {services: [0xffe0]}], optionalServices: SERVICES});
    this.use(d); await this.connect();
  }
  // dopo un ricaricamento alcuni Chrome restituiscono il riscaldatore già autorizzato
  async resume(id) {
    if (!navigator.bluetooth || !navigator.bluetooth.getDevices) return false;
    const d = (await navigator.bluetooth.getDevices()).find(x => x.id === id);
    if (!d) return false;
    this.use(d); this.want = true;
    try { await this.connect(); } catch (e) { if (this.want) this.retry(); }
    return true;
  }
  use(d) {
    if (this.dev) { this.dev.removeEventListener('gattserverdisconnected', this.onLost); if (this.dev !== d && this.dev.gatt.connected) this.dev.gatt.disconnect(); }
    this.dev = d; this.name = d.name || 'Riscaldatore'; this.s = null; d.addEventListener('gattserverdisconnected', this.onLost);
  }
  async connect() {
    this.want = true; this.set('connecting');
    try {
      const srv = await this.dev.gatt.connect();
      let svc = null, ch = null;
      for (const u of SERVICES) { try { svc = await srv.getPrimaryService(u); ch = await svc.getCharacteristic(CHAR[u]); break; } catch (e) { svc = ch = null; } }
      if (!ch) { this.want = false; this.dev.gatt.disconnect(); throw new Error('questo dispositivo non è un riscaldatore compatibile'); }
      for (const c of await svc.getCharacteristics()) {
        if (!(c.properties.notify || c.properties.indicate)) continue;
        c.removeEventListener('characteristicvaluechanged', this.onData); c.addEventListener('characteristicvaluechanged', this.onData);
        await c.startNotifications();
      }
      if (!this.want) { this.dev.gatt.disconnect(); return; }
      this.ch = ch; this.since = Date.now(); this.set('on');
      await this.cmd(1);
      clearInterval(this.timer);
      this.timer = setInterval(() => { this.onUpdate(); if (this.ch && !this.pending) this.cmd(1); }, 2500);
    } catch (e) { this.ch = null; this.set(this.want ? 'lost' : 'idle'); throw e; }
  }
  async retry() {
    if (this.retrying) return; this.retrying = true;
    for (let i = 0; this.want && this.status !== 'on'; i++) {
      await sleep(Math.min(30000, 2000 * 2 ** Math.min(i, 4)));
      if (!this.want || this.status === 'on') break;
      try { await this.connect(); } catch (e) { /* riprova */ }
    }
    this.retrying = false;
  }
  disconnect() { this.want = false; clearInterval(this.timer); this.ch = this.s = null; try { this.dev.gatt.disconnect(); } catch (e) { /* già chiuso */ } this.set('idle'); }
  /* Un comando alla volta; ognuno attende una risposta. Se il collegamento è cambiato
     mentre era in coda viene scartato: un'accensione non parte mai in ritardo. */
  cmd(c, a = 0) {
    this.pending++; const ch = this.ch;
    const run = async () => {
      try {
        if (!ch || ch !== this.ch) return false;
        const got = new Promise(r => { this.got = r; }), pk = packet(this.getPin(), c, a);
        if (ch.properties.write) await ch.writeValueWithResponse(pk); else await ch.writeValueWithoutResponse(pk);
        const ok = await Promise.race([got.then(() => true), sleep(4000).then(() => false)]);
        await sleep(250); return ok;
      } catch (e) { return false; } finally { this.got = null; this.pending--; }
    };
    return (this.q = this.q.then(run));
  }
  power(on) { return this.cmd(3, on ? 1 : 0); }
  setMode(m) { return this.cmd(2, m); }
  setValue(v) { const s = this.s; if (!s) return Promise.resolve(false);
    return this.cmd(4, s.mode === 2 ? (s.fahrenheit ? Math.round(clamp(v, 8, 36) * 9 / 5 + 32) : clamp(v, 8, 36)) : clamp(v, 1, s.maxLevel || 10)); }
}
globalThis.Heater = Heater; globalThis.HeaterProtocol = {packet, parse};
})();
