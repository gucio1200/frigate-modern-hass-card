// Smoke test: build the card and the editor against a stub DOM.
//
// node --check only proves the bundle parses. It cannot catch a variable used
// before its declaration, a typo in a template string, or a missing import,
// all of which only surface when the code actually runs. The editor is the
// riskiest part here because it renders one large template and cannot be tried
// out without Home Assistant.
//
// Usage: node tools/smoke.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const bundle = path.join(__dirname, '..', 'frigate-modern-hass-card.js');
const source = fs.readFileSync(bundle, 'utf8');

const noop = () => {};
const makeEl = () => ({
  style: { setProperty: noop, removeProperty: noop, cssText: '' },
  classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
  dataset: {},
  children: [],
  set innerHTML(_v) {}, get innerHTML() { return ''; },
  appendChild: noop, insertAdjacentElement: noop, insertAdjacentHTML: noop,
  removeChild: noop, remove: noop, addEventListener: noop, removeEventListener: noop,
  querySelector: () => null, querySelectorAll: () => [],
  getBoundingClientRect: () => ({ width: 800, height: 450, top: 0, left: 0 }),
  offsetWidth: 800, offsetHeight: 450, isConnected: true,
});

class StubElement {
  constructor() { Object.assign(this, makeEl()); }
  attachShadow() { this.shadowRoot = makeEl(); return this.shadowRoot; }
  dispatchEvent() { return true; }
}

const registry = new Map();
const context = {
  HTMLElement: StubElement,
  customElements: {
    define: (name, cls) => registry.set(name, cls),
    get: (name) => registry.get(name),
    whenDefined: () => Promise.resolve(),
  },
  document: {
    createElement: () => makeEl(),
    addEventListener: noop,
    hidden: false,
    fullscreenEnabled: true,
  },
  window: { customCards: [], navigator: { userAgent: 'node' }, addEventListener: noop },
  navigator: { userAgent: 'node' },
  WebSocket: { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 },
  MediaSource: function () {},
  RTCPeerConnection: function () {},
  ResizeObserver: function () { return { observe: noop, disconnect: noop }; },
  IntersectionObserver: function () { return { observe: noop, disconnect: noop }; },
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  requestAnimationFrame: (fn) => fn(),
  URL: { createObjectURL: () => 'blob:stub', revokeObjectURL: noop },
  fetch: () => Promise.reject(new Error('no network in smoke test')),
};
context.window.document = context.document;
context.globalThis = context;
vm.createContext(context);

const fail = (what, err) => {
  console.error(`FAIL ${what}: ${err && err.message ? err.message : err}`);
  process.exit(1);
};

try {
  vm.runInContext(source, context, { filename: 'frigate-modern-hass-card.js' });
} catch (err) {
  fail('loading the bundle', err);
}

const cardTag = [...registry.keys()].find((k) => !k.endsWith('-editor') && k.includes('frigate-modern'));
const editorTag = [...registry.keys()].find((k) => k.endsWith('-editor'));
if (!cardTag || !editorTag) fail('registration', `card=${cardTag} editor=${editorTag}`);

// The editor renders its whole panel from setConfig, which is where a variable
// used before its declaration blows up.
const configs = [
  { camera_entity: 'camera.one' },
  { cameras: [{ entity: 'camera.one', color: '#ff8800' }, { entity: 'camera.two', span: 2 }] },
  { cameras: [{ entity: 'camera.one' }], grid_layout: '6-big' },
  { cameras: [{ entity: 'camera.one' }], grid_columns: 3, live_provider: 'go2rtc' },
];

for (const config of configs) {
  const label = JSON.stringify(config);
  try {
    const editor = new (registry.get(editorTag))();
    editor.hass = { states: { 'camera.one': { attributes: { camera_name: 'one' }, state: 'idle' } } };
    editor.setConfig(config);
  } catch (err) {
    fail(`editor with ${label}`, err);
  }
  try {
    const card = new (registry.get(cardTag))();
    card.setConfig(config);
  } catch (err) {
    fail(`card with ${label}`, err);
  }
}

// Lifecycle (#15): Home Assistant can detach a card when you leave a view and
// reattach the same instance when you come back. Whatever disconnectedCallback
// stops, connectedCallback has to start again, and a card that was never
// started must not be started from there.
function lifecycle(viewMode) {
  const card = new (registry.get(cardTag))();
  card.setConfig({ cameras: [{ entity: 'camera.one' }, { entity: 'camera.two' }] });
  const calls = [];
  for (const m of ['_mountEngine', '_mountGrid', '_subscribe', '_loadWindow', '_startRefresh']) {
    card[m] = () => { calls.push(m); };
  }
  card.connectedCallback();
  if (calls.length) fail('lifecycle', `a card that never started did work on attach: ${calls}`);
  card._hass = { states: {} };
  card._started = true;
  card._viewMode = viewMode;
  card.disconnectedCallback();
  card.connectedCallback();
  const want = viewMode === 'grid' ? '_mountGrid' : '_mountEngine';
  for (const m of [want, '_subscribe', '_startRefresh', '_loadWindow']) {
    if (!calls.includes(m)) fail('lifecycle', `${viewMode} view: ${m} not restored after reattach (got ${calls})`);
  }
  calls.length = 0;
  card.connectedCallback();
  if (calls.length) fail('lifecycle', `a second attach without a detach did work again: ${calls}`);
}
try { lifecycle('single'); lifecycle('grid'); } catch (err) { fail('lifecycle', err); }

// Timeline: events too close to tell apart become one counted block, events
// far apart stay separate ticks, and in grid view each carries its camera.
function timeline() {
  const card = new (registry.get(cardTag))();
  card.setConfig({ cameras: [{ entity: 'camera.one' }, { entity: 'camera.two' }] });
  card._camCache['camera.one'] = { cam: 'one' };
  card._camCache['camera.two'] = { cam: 'two' };
  card._eventsMode = 'all';
  card._winStart = 0; card._winEnd = 1000;
  const ev = (t, cam, label = 'person') => ({ id: `${t}-x`, start_time: t, camera: cam, label });
  // At 1000px for 1000s, 1s is 1px: three within 9px of each other, two alone.
  card._allDisplayEvents = () => [ev(100, 'one'), ev(104, 'two'), ev(108, 'one'), ev(500, 'two'), ev(900, 'one')];
  let html = '';
  const track = { clientWidth: 1000, set innerHTML(v) { html = v; } };
  card._$ = sel => (sel === '#tl-track' ? track : null);
  card._renderTimeline();
  const grp = html.match(/class="t-grp"[^>]*>(\d+)</g) || [];
  const ticks = html.match(/class="t-ev"/g) || [];
  if (grp.length !== 1 || !/>3</.test(grp[0])) fail('timeline', `expected one group of 3, got ${grp}`);
  if (ticks.length !== 2) fail('timeline', `expected 2 separate ticks, got ${ticks.length}`);
  if (!/data-cis="0,1"/.test(html)) fail('timeline', 'group does not name both cameras');
  if (!/data-tick="500-x" data-cis="1"/.test(html)) fail('timeline', 'tick does not name its camera');
  // Zooming into a block and pressing Back returns to exactly the window before.
  card._loadWindow = () => {}; card._renderRange = () => {};
  card._winStart = 1000; card._winEnd = 2000;
  card._zoomTo(1100, 1108);
  if (card._winStart === 1000) fail('timeline', 'zooming into a block did not change the window');
  card._zoomBack();
  if (card._winStart !== 1000 || card._winEnd !== 2000) fail('timeline', `Back gave ${card._winStart}-${card._winEnd}, not 1000-2000`);
  card._zoomTo(1100, 1108); card._goNow();
  if (card._zoomStack.length) fail('timeline', 'Now left a way back behind');
  // A group that zooming cannot separate is offered as a list instead.
  const block = a => ({ dataset: { grpS: String(a), grpE: String(a + 4), grpIds: 'x,y' } });
  card._pickGroup = () => {};
  card._winStart = 0; card._winEnd = 21600;
  if (card._openGroup(block(100)) !== 'zoom') fail('timeline', 'a group in a 6 hour window should zoom in');
  card._winStart = 0; card._winEnd = 300;
  if (card._openGroup(block(100)) !== 'pick') fail('timeline', 'a group at the closest zoom should be listed, not zoomed again');
}
try { timeline(); } catch (err) { fail('timeline', err); }

// Recordings tab in grid view: every camera's recordings, each row naming its
// camera so a tap can play it in that camera's single view.
function recordingsInGrid() {
  const card = new (registry.get(cardTag))();
  card.setConfig({ cameras: [{ entity: 'camera.one' }, { entity: 'camera.two' }] });
  card._camCache['camera.one'] = { cam: 'one', recordings: [{ start_time: 100, end_time: 200 }] };
  card._camCache['camera.two'] = { cam: 'two', recordings: [{ start_time: 300, end_time: 400 }] };
  card._eventsMode = 'all';
  let html = '';
  card._renderRecordings({ set innerHTML(v) { html = v; } });
  if (!/data-ci="0"/.test(html) || !/data-ci="1"/.test(html)) fail('recordings', `grid view should list both cameras, got ${html.slice(0, 200)}`);
}
try { recordingsInGrid(); } catch (err) { fail('recordings', err); }

// Grid view loads every camera's recordings for the window on screen, not only
// the active camera's.
async function recordingsLoaded() {
  const card = new (registry.get(cardTag))();
  card.setConfig({ cameras: [{ entity: 'camera.one' }, { entity: 'camera.two' }] });
  for (const [e, c] of [['camera.one', 'one'], ['camera.two', 'two']]) card._camCache[e] = { cam: c, clientId: 'frigate', discovered: true };
  card._activeCamIdx = 0; card._eventsMode = 'all'; card._winStart = 0; card._winEnd = 1000;
  card._ws = async q => (q.type === 'frigate/recordings/get' ? [{ start_time: 10, end_time: 20, camera: q.camera }] : []);
  card._renderList = () => {}; card._renderTimeline = () => {};
  await card._loadAllCamsBackground();
  for (const e of ['camera.one', 'camera.two']) {
    if (!(card._camCache[e].recordings || []).length) fail('recordings', `${e} has no recordings after loading the grid`);
  }
}
function denseTimeline() {
  const card = new (registry.get(cardTag))();
  card.setConfig({ cameras: [{ entity: 'camera.one' }, { entity: 'camera.two' }], large_controls: true });
  card._camCache['camera.one'] = { cam: 'one' };
  card._camCache['camera.two'] = { cam: 'two' };
  card._eventsMode = 'all'; card._winStart = 0; card._winEnd = 86400;
  const evs = Array.from({ length: 900 }, (_, i) => ({ id: `e${i}`, start_time: 20000 + i * 40, camera: i % 3 ? 'one' : 'two', label: 'person' }));
  card._allDisplayEvents = () => evs;
  let html = '';
  const track = { clientWidth: 1600, set innerHTML(v) { html = v; } };
  card._$ = sel => (sel === '#tl-track' ? track : null);
  card._renderTimeline();
  const counts = [...html.matchAll(/class="t-grp[^>]*>(\d+)</g)].map(m => Number(m[1]));
  const shown = counts.reduce((a, b) => a + b, (html.match(/class="t-ev"/g) || []).length);
  if (shown !== evs.length) fail('dense timeline', `${shown} of ${evs.length} events are on the timeline`);
  if (counts.length < 10) fail('dense timeline', `ten busy hours became ${counts.length} blocks`);
  const boxes = card._groupEvents(evs, 0, 86400, 1600).map(g => g.box);
  if (boxes.some((b, i) => i && boxes[i - 1][1] > b[0])) fail('dense timeline', 'blocks overlap');
}
try { denseTimeline(); } catch (err) { fail('dense timeline', err); }

function liveWindow() {
  const card = new (registry.get(cardTag))();
  card.setConfig({ cameras: [{ entity: 'camera.one' }] });
  const now = Math.floor(Date.now() / 1000);
  let loads = 0, reloads = 0, push = null;
  card._loadWindow = () => { loads++; };
  card._scheduleReload = () => { reloads++; };
  card._hass = { connected: true, connection: { subscribeMessage: cb => { push = cb; return Promise.resolve(noop); } } };
  const put = (start, end, live, stack = [], day = null) => { card._winStart = start; card._winEnd = end; card._liveEnd = live; card._zoomStack = stack; card._dayStart = day; card._advance(); };
  put(now - 4200, now - 600, now - 600);
  if (card._winEnd < now || card._winEnd - card._winStart !== 3600) fail('live window', 'did not move on to now');
  put(now - 4200, now - 600, now - 600, [[0, 1]]);
  if (card._winEnd !== now - 600) fail('live window', 'moved while zoomed in');
  put(now - 90000, now - 86400, now - 600);
  if (card._winEnd !== now - 86400) fail('live window', 'moved while looking at the past');
  put(now - 5000, now - 600, now - 600, [], now - 5000);
  if (card._winEnd < now || card._winStart !== now - 5000) fail('live window', 'today should keep its midnight start');
  context.document.hidden = true; card._refreshLive(); context.document.hidden = false;
  if (loads) fail('live window', 'loaded while the page was hidden');
  card._refreshLive();
  if (loads !== 1) fail('live window', 'did not load while on screen');
  card._cc = () => ({ clientId: 'frigate', cam: 'one' });
  card._subscribe();
  push('{"type":"end"}'); push({ type: 'end' }); push('{"type":"new"}');
  if (reloads !== 2) fail('live window', `2 finished events caused ${reloads} reloads`);
}
try { liveWindow(); } catch (err) { fail('live window', err); }

async function everyEvent() {
  const card = new (registry.get(cardTag))();
  card.setConfig({ cameras: [{ entity: 'camera.one' }] });
  const ev = (id, start, end) => ({ id, start_time: start, end_time: end, camera: 'one', label: 'person' });
  const all = Array.from({ length: 4500 }, (_, i) => ev(`e${i}`, 10 + Math.floor(i / 3), 11 + Math.floor(i / 3)));
  let asked = [];
  card._ws = async q => { asked.push(q); return all.filter(e => e.start_time > q.after && e.start_time < q.before).reverse().slice(0, q.limit); };
  const cc = { cam: 'one', clientId: 'frigate' };
  const first = await card._eventsIn(cc, 0, 5000);
  if (first.length !== 4500) fail('every event', `${first.length} of 4500 events loaded`);
  all.push(ev('late', 5010, null));
  asked = [];
  const next = await card._eventsIn(cc, 100, 5030);
  if (next.length !== all.filter(e => e.start_time > 100).length || next[0].id !== 'late') fail('every event', 'the next window lost events');
  if (asked.length !== 1 || asked[0].after < 4000) fail('every event', 'the next window was loaded from the start');
  asked = [];
  const zoomed = await card._eventsIn(cc, 200, 300);
  if (zoomed.length !== all.filter(e => e.start_time > 200 && e.start_time < 300).length) fail('every event', 'zooming in lost events');
  if ((await card._eventsIn(cc, 100, 5030)).length !== next.length) fail('every event', 'coming back from a zoom lost events');
  if (asked.length) fail('every event', 'zooming in and back loaded the window again');
}

async function onlyMissing() {
  const card = new (registry.get(cardTag))();
  card.setConfig({ cameras: [{ entity: 'camera.one' }] });
  const all = Array.from({ length: 900 }, (_, i) => ({ id: `s${i}`, start_time: i * 10, end_time: i * 10 + 10 }));
  let asked = [];
  const answer = async q => { asked.push(q); return all.filter(r => r.end_time >= q.after && r.start_time <= q.before); };
  card._ws = answer;
  const cc = { cam: 'one', clientId: 'frigate' };
  const look = async (after, before, what) => {
    asked = [];
    const got = await card._recsIn(cc, after, before), want = all.filter(r => r.end_time > after && r.start_time < before);
    if (got.map(r => r.id).join() !== want.map(r => r.id).join()) fail('only missing', `${what}: ${got.length} of ${want.length} recordings`);
    return asked.reduce((s, q) => s + q.before - q.after, 0);
  };
  await look(4000, 8000, 'opening');
  const back = await look(3000, 7000, 'dragging back');
  if (back > 1100) fail('only missing', `dragging back by 1000 s loaded ${back} s`);
  const again = await look(3500, 7500, 'dragging forward');
  if (again) fail('only missing', `a stretch that was here already was loaded again: ${again} s`);
  const wide = await look(1000, 8500, 'zooming out');
  if (wide > 3000) fail('only missing', `zooming out by 2500 s loaded ${wide} s`);
  card._ws = async () => { throw new Error('offline'); };
  await card._recsIn(cc, 500, 6000).then(() => fail('only missing', 'a failed load looked complete'), () => {});
  card._ws = answer;
  await look(500, 6000, 'after a failed load');
  const both = await Promise.all([card._recsIn(cc, 200, 5000), card._recsIn(cc, 100, 5000)]);
  if (both[1].length !== all.filter(r => r.end_time > 100 && r.start_time < 5000).length) fail('only missing', 'two loads at once lost recordings');
}

recordingsLoaded()
  .then(everyEvent)
  .then(onlyMissing)
  .then(() => console.log(`OK smoke test: ${cardTag} and ${editorTag} render for ${configs.length} configs, lifecycle restores after reattach, timeline groups close events and shows every one of them, live window follows the clock, grid loads every camera's recordings, moving the timeline loads only what is missing`))
  .catch(err => fail('recordings', err));

