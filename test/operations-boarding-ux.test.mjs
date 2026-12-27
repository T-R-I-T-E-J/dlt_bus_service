/* Operations console: the reason panel, today's departure by default,
   forgiving search, and moving a booking to another departure. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

globalThis.window ||= {};
const {DLT} = await import('../dlt-client.js');

function admin(api, role = 'OPS_ADMIN') {
  const source = readFileSync(new URL('../DLT Admin.dc.html', import.meta.url), 'utf8')
    .match(/<script[^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/)[1];
  class Logic { setState(p, done) { Object.assign(this.state, typeof p === 'function' ? p(this.state) : p); done?.(); } }
  const dlt = {auth: {current: () => ({role, name: 'Operator'})}, can: () => true,
    fmt: DLT.fmt, fare: DLT.fare, roleLabel: DLT.roleLabel, ...api};
  const Page = new Function('DCLogic', 'DLT', 'window', source + '\nreturn Component;')(Logic, dlt, {});
  const p = new Page();
  p.state.ready = true;
  return p;
}
const H = 3600000;
const iso = ms => new Date(ms).toISOString();
/* noon India time today, so "today" is stable whatever time the test runs */
const noonIST = (() => { const d = new Date().toLocaleDateString('en-CA', {timeZone: 'Asia/Kolkata'}); return Date.parse(d + 'T12:00:00+05:30'); })();

function boarding(p, trips, passengers) {
  p.state.section = 'Boarding';
  p.state.data.allTrips = trips;
  p.state.data.manifest = {trip: null, passengers: passengers.map((x, i) => ({
    passengerId: 'p' + i, name: 'Asha Rao', studentId: 'WU2026001', bookingCode: 'DLT-AB12', seatNumber: '2A',
    seatType: 'WINDOW', boardingStatus: 'NOT_BOARDED', phone: '9876543210', ...x}))};
  return p.renderVals();
}

test('boarding opens on today’s departure, not an older trip that is still open', () => {
  const realNow = Date.now;
  Date.now = () => noonIST;
  try {
    const p = admin({});
    const trips = [
      {id: 'old', status: 'OPEN', departureAt: iso(noonIST - 48 * H)},
      {id: 'tomorrow', status: 'OPEN', departureAt: iso(noonIST + 24 * H)},
      {id: 'today-later', status: 'OPEN', departureAt: iso(noonIST + 5 * H)},
      {id: 'today-done', status: 'COMPLETED', departureAt: iso(noonIST - 3 * H)},
    ];
    assert.equal(p._tripIdFor({role: 'OPS_ADMIN'}, {...p.state, data: {allTrips: trips}}), 'today-later');
    trips.push({id: 'today-boarding', status: 'BOARDING', departureAt: iso(noonIST + 0.25 * H)});
    assert.equal(p._tripIdFor({role: 'OPS_ADMIN'}, {...p.state, data: {allTrips: trips}}), 'today-boarding');
    const noToday = trips.filter(t => t.id === 'old' || t.id === 'tomorrow');
    assert.equal(p._tripIdFor({role: 'OPS_ADMIN'}, {...p.state, data: {allTrips: noToday}}), 'tomorrow',
      'with nothing today, the next upcoming departure — never an old one');
    const v = boarding(p, trips, []);
    assert.ok(v.boardTripOptions.some(o => /^Today · /.test(o.label)));
    assert.ok(v.boardTripOptions.some(o => /^Tomorrow · /.test(o.label)));
    assert.equal(v.boardTripId, 'today-boarding');
    /* a trip staff picked by hand stays picked */
    p.state.boardTripId = 'tomorrow';
    assert.equal(p.renderVals().boardTripId, 'tomorrow');
  } finally { Date.now = realNow; }
});

test('manual boarding opens one panel with quick reasons; a tap fills the reason and confirm boards', async () => {
  const calls = [];
  const p = admin({boarding: {manual: async (id, reason, trip) => { calls.push([id, reason, trip]); return {name: 'Asha Rao', at: iso(Date.now())}; },
    manifest: async () => ({trip: null, passengers: []}), events: async () => []}});
  let v = boarding(p, [{id: 'T1', status: 'BOARDING', departureAt: iso(Date.now() + H)}], [{}]);
  assert.equal(v.reasonPromptOpen, false);
  v.boardList[0].actions.find(a => a.label === 'Board manually').onPick();
  v = p.renderVals();
  assert.equal(v.reasonPromptOpen, true);
  assert.equal(v.reasonTitle, 'Manual boarding');
  assert.ok(v.reasonPresets.some(r => /existing pass/i.test(r.label)), 'an "existing pass" quick reason is offered');

  await v.confirmReason();
  assert.equal(calls.length, 0, 'no reason, no action');
  assert.equal(p.renderVals().reasonPromptOpen, true, 'the panel stays open to fix it');

  v.reasonPresets[0].onPick();
  v = p.renderVals();
  assert.equal(v.reasonValue, v.reasonPresets[0].label);
  assert.equal(v.reasonPresets[0].pressed, 'true');
  await v.confirmReason();
  assert.deepEqual(calls, [['p0', 'Showed an existing pass (screenshot or download)', 'T1']]);
  assert.equal(p.renderVals().reasonPromptOpen, false);
});

test('Escape closes the reason panel without acting', () => {
  const p = admin({});
  const v = boarding(p, [{id: 'T1', status: 'BOARDING', departureAt: iso(Date.now() + H)}], [{}]);
  v.boardList[0].actions.find(a => a.label === 'Deny').onPick();
  assert.equal(p.renderVals().reasonPromptOpen, true);
  p.renderVals().onReasonKey({key: 'Escape', preventDefault() {}, target: {}});
  assert.equal(p.renderVals().reasonPromptOpen, false);
});

test('operations can move a passenger’s booking to another departure with the same fare', async () => {
  const moved = [];
  const now = Date.now();
  const trips = [
    {id: 'T1', status: 'BOARDING', price: 320, available: 3, departureAt: iso(now + H)},
    {id: 'T2', status: 'OPEN', price: 320, available: 9, departureAt: iso(now + 6 * H)},
    {id: 'PRICEY', status: 'OPEN', price: 350, available: 9, departureAt: iso(now + 7 * H)},
    {id: 'GONE', status: 'OPEN', price: 320, available: 9, departureAt: iso(now - H)},
    {id: 'DONE', status: 'COMPLETED', price: 320, available: 0, departureAt: iso(now + 8 * H)},
  ];
  const p = admin({admin: {
      moveBooking: async (id, trip, reason) => { moved.push([id, trip, reason]); return {code: 'DLT-AB12', moved: 1, seats: '2A', toDepartureAt: trips[1].departureAt}; },
      listAllTrips: async () => trips, routes: async () => []},
    boarding: {manifest: async () => ({trip: null, passengers: []}), events: async () => []}});
  p.state.boardTripId = 'T1';
  let v = boarding(p, trips, [{bookingId: 'B1'}]);
  const move = v.boardList[0].actions.find(a => a.label === 'Move trip');
  assert.ok(move, 'Move trip is offered on a not-yet-boarded passenger');
  move.onPick();
  v = p.renderVals();
  assert.equal(v.reasonTitle, 'Move to another trip');
  assert.deepEqual(v.reasonChoices.map(c => c.value), ['T2'], 'only later departures with the same fare, never this one');

  v.reasonPresets[0].onPick();
  await p.renderVals().confirmReason();
  assert.equal(moved.length, 0, 'a departure must be chosen');

  v.onReasonChoice({target: {value: 'T2'}});
  await p.renderVals().confirmReason();
  assert.deepEqual(moved, [['B1', 'T2', 'Student asked for a different time']]);
  assert.match(p.state.toast.text || p.state.toast.message || JSON.stringify(p.state.toast), /DLT-AB12 moved/);
});

test('boarding staff never see Move trip', () => {
  const p = admin({}, 'BOARDING_STAFF');
  p.state.data.scannerTrip = {assigned: true, trip: {id: 'T1'}};
  const v = boarding(p, [], [{bookingId: null}]);
  assert.equal(v.boardList[0].actions.some(a => a.label === 'Move trip'), false);
});

test('passenger search ignores spaces, dashes, case and +91', () => {
  const p = admin({});
  const rows = [{name: 'Asha Rao', phone: '9876543210', bookingCode: 'DLT-AB12'},
    {name: 'Ravi Kumar', phone: '9123456780', bookingCode: 'DLT-ZZ99', studentId: 'WU2026777', seatNumber: '5C'}];
  for (const [q, n] of [['+91 98765 43210', 'Asha Rao'], ['+91 91234', 'Ravi Kumar'], ['919876543210', 'Asha Rao'], ['dltzz99', 'Ravi Kumar'], ['ASHA', 'Asha Rao'], ['wu2026-777', 'Ravi Kumar']]) {
    p.state.manifestQuery = q;
    const v = boarding(p, [], rows);
    assert.deepEqual(v.boardList.map(r => r.name), [n], q);
  }
});

test('students: instant search across name, email, student ID and phone, with filters', () => {
  const p = admin({});
  p.state.section = 'Students';
  p.state.data.students = [
    {id: '1', name: 'Asha Rao', email: 'asha.rao@woxsen.edu.in', studentId: 'WU2026001', phone: '9876543210', bookings: 2, upcoming: 1, past: 1, nextTripAt: iso(Date.now() + 30 * H), emailVerified: true},
    {id: '2', name: 'Ravi Kumar', email: 'ravi.k@woxsen.edu.in', studentId: 'WU2026002', phone: '9123456780', bookings: 0, upcoming: 0, past: 0, emailVerified: false},
  ];
  let v = p.renderVals();
  assert.equal(v.students.length, 2);
  assert.equal(v.studentCountLabel, '2 passengers');
  v.onStudentQuery({target: {value: '+91 91234 56780'}});
  v = p.renderVals();
  assert.deepEqual(v.students.map(s => s.name), ['Ravi Kumar']);
  assert.equal(v.studentCountLabel, '1 of 2 passengers');
  v.onStudentQuery({target: {value: 'asha.rao'}});
  assert.deepEqual(p.renderVals().students.map(s => s.name), ['Asha Rao']);
  v.clearStudentQuery();
  p.renderVals().studentFilters.find(f => f.label === 'Email not verified').onPick();
  assert.deepEqual(p.renderVals().students.map(s => s.name), ['Ravi Kumar']);
  p.renderVals().studentFilters.find(f => f.label === 'Travelling soon').onPick();
  assert.deepEqual(p.renderVals().students.map(s => s.name), ['Asha Rao']);
  p.state.studentQuery = 'nobody';
  assert.equal(p.renderVals().noStudentMatch, true);
});

test('dashboard: live trips and money collected show even on a day with no departure', () => {
  const p = admin({});
  p.state.section = 'Dashboard';
  const now = Date.now();
  p.state.data.dashboard = {
    tripsToday: 0, passengers: 0, boarded: 0, alerts: [], activity: [],
    collectedToday: 1600, bookingsToday: 5, refundedToday: 0,
    liveTotals: {trips: 2, sold: 23, sellable: 79, revenue: 7360},
    liveTrips: [
      {id: 'T1', departureAt: new Date(now + 26 * H).toISOString(), status: 'OPEN', vehicle: 'DLT-01', capacity: 40, sellable: 39,
        seatsBooked: 18, seatsLeft: 21, passengers: 18, boarded: 0, waiting: 0, revenue: 5760},
      {id: 'T2', departureAt: new Date(now + 50 * H).toISOString(), status: 'OPEN', vehicle: 'DLT-02', capacity: 40, sellable: 40,
        seatsBooked: 5, seatsLeft: 35, passengers: 5, boarded: 0, waiting: 2, revenue: 1600},
    ],
  };
  const v = p.renderVals();
  const card = l => v.metrics.find(m => m.label === l);
  assert.equal(card('Live trips').value, '2');
  assert.equal(card('Seats sold').value, '23/79');
  assert.match(card('Seats sold').sub, /29% full · 56 left/);
  assert.equal(card('Collected today').value, '₹1,600');
  assert.match(card('Collected today').sub, /5 bookings today/);
  assert.equal(card('Boarding').sub, 'no departure today');
  assert.equal(v.liveTrips.length, 2);
  assert.equal(v.liveTrips[0].pct, 46);
  assert.match(v.liveTrips[0].sold, /18 of 39 sold · 21 left/);
  assert.match(v.liveTrips[1].sold, /2 waiting/);
  assert.equal(v.noLiveTrips, false);
  v.liveTrips[1].onOpen();
  assert.equal(p.state.section, 'Boarding');
  assert.equal(p.state.boardTripId, 'T2', 'Passengers opens that trip’s list');
});

test('trips page shows active trips by default, soonest first; cancelled and completed only when asked', () => {
  const p = admin({});
  p.state.section = 'Trips';
  const now = Date.now();
  const t = (id, status, h) => ({id, status, departureAt: new Date(now + h * H).toISOString(), price: 320, available: 10,
    capacity: 40, booked: 30, revenue: 0, waitlistCount: 0, assignedStaff: [], staffUserIds: [], routeCode: 'WX-MY',
    origin: 'Woxsen University', destination: 'Miyapur Metro', vehicle: {name: 'DLT-01', registration: 'TG01A0001'}});
  p.state.data.allTrips = [t('open-later', 'OPEN', 48), t('cancelled', 'CANCELLED', 30), t('open-soon', 'OPEN', 20),
    t('done', 'COMPLETED', -150), t('draft', 'DRAFT', 72)];
  const v = p.renderVals();
  assert.deepEqual(v.tripRows.map(r => r.status), ['OPEN', 'OPEN', 'DRAFT'], 'only active trips, no cancelled or completed');
  assert.deepEqual(v.tripRows.map(r => r.seats), ['30/40', '30/40', '30/40']);
  const soonest = new Date(now + 20 * H), later = new Date(now + 48 * H);
  assert.deepEqual(v.tripRows.slice(0, 2).map(r => r.depart), [DLT.fmt.time(soonest), DLT.fmt.time(later)], 'soonest first');
  assert.deepEqual(v.tripFilters.map(f => f.label + ' ' + f.count), ['Active 3', 'Completed 1', 'Cancelled 1', 'All 5']);
  v.tripFilters.find(f => f.label === 'Cancelled').onPick();
  assert.equal(p.renderVals().tripRows.length, 1);
  p.renderVals().tripFilters.find(f => f.label === 'All').onPick();
  assert.equal(p.renderVals().tripRows.length, 5);
  p.state.data.allTrips = [t('cancelled', 'CANCELLED', 30)];
  p.state.tripFilter = 'active';
  assert.equal(p.renderVals().noTripsInFilter, true);
});


test('undo close booking reopens the selected departure and refreshes its actions', async () => {
  const calls = [];
  const p = admin({admin: {setTripStatus: async (...args) => calls.push(args)}});
  p.state.section = 'Trips';
  p.state.data.allTrips = [{id: 'T1', status: 'BOOKING_CLOSED', departureAt: iso(Date.now() + 48 * H)}];
  let refreshed = 0;
  p._reloadTrips = async () => { refreshed++; p.state.data.allTrips[0].status = 'OPEN'; };
  const row = p.renderVals().tripRows[0];
  assert.equal(row.act, 'Start boarding');
  assert.equal(row.canReopen, true);
  await row.onReopen();
  assert.deepEqual(calls, [['T1', 'OPEN', 'Booking reopened by operations after closing']]);
  assert.equal(refreshed, 1);
  assert.equal(p.renderVals().tripRows[0].canReopen, false);
  assert.equal(p.renderVals().tripRows[0].act, 'Close booking');
});

test('undo close booking is only offered for closed bookings with status permission', () => {
  const p = admin({});
  p.state.section = 'Trips';
  for (const status of ['DRAFT', 'OPEN', 'BOOKING_CLOSED', 'BOARDING', 'DEPARTED', 'COMPLETED', 'CANCELLED']) {
    p.state.tripFilter = 'all';
    p.state.data.allTrips = [{id: 'T1', status, departureAt: iso(Date.now() + 48 * H)}];
    assert.equal(p.renderVals().tripRows[0].canReopen, status === 'BOOKING_CLOSED', status);
  }
  const denied = admin({can: (role, permission) => permission !== 'trip.status'});
  denied.state.data.allTrips = [{id: 'T1', status: 'BOOKING_CLOSED', departureAt: iso(Date.now() + 48 * H)}];
  assert.equal(denied.renderVals().tripRows[0].canReopen, false);
});

test('a refused reopen reports the server error and leaves booking closed', async () => {
  const p = admin({admin: {setTripStatus: async () => { throw new Error('Cannot reopen after booking cutoff'); }}});
  p.state.section = 'Trips';
  p.state.data.allTrips = [{id: 'T1', status: 'BOOKING_CLOSED', departureAt: iso(Date.now() + 0.5 * H)}];
  let error;
  p.bad = e => { error = e.message; };
  p._reloadTrips = async () => assert.fail('must not refresh as if reopening succeeded');
  await p.renderVals().tripRows[0].onReopen();
  assert.equal(error, 'Cannot reopen after booking cutoff');
  assert.equal(p.state.data.allTrips[0].status, 'BOOKING_CLOSED');
});


function blockedSeatPage(api = {}) {
  const p = admin(api, 'SUPER_ADMIN');
  p.state.section = 'Trips'; p.state.seatTripId = 'T1';
  p.state.data.allTrips = [{id:'T1',status:'OPEN',price:320,available:0,assignedStaff:[],staffUserIds:[],departureAt:iso(Date.now()+48*H)}];
  p.state.data.seatMap = [{row:2,seats:[{seatNumber:'2A',status:'BLOCKED',blockReason:'Waiting customer'}]}];
  return p;
}

test('a blocked seat opens assignment details without releasing it; paid assignment uses the chosen account and exact seat', async () => {
  let saved;
  const customer = {id:'C1',name:'Customer One',email:'customer@example.com',phone:'9876543210',studentId:'WU1234'};
  const p = blockedSeatPage({admin:{students:async()=>[customer],createManualBooking:async input=>{saved=input;return {id:'B1',code:'DLT-TEST'};}}});
  p._loadSeatMap=async()=>{};p._reloadTrips=async()=>{};
  await p.renderVals().adminSeats[0].onPick();
  assert.equal(p.renderVals().blockedPanel,true);
  assert.equal(p.renderVals().blockedReason,'Waiting customer');
  p.renderVals().onAssignCustomer({target:{value:'C1'}});
  p.renderVals().onAssignRef({target:{value:'UTR-123'}});
  p.renderVals().onAssignReason({target:{value:'Paid using office QR'}});
  await p.renderVals().assignBlocked();
  assert.equal(saved,undefined,'payment must be confirmed first');
  p.renderVals().onAssignPaid({target:{checked:true}});
  await p.renderVals().assignBlocked();
  assert.equal(saved.userId,'C1');assert.equal(saved.externalReference,'UTR-123');
  assert.equal(saved.passengers[0].seatNumber,'2A');assert.equal(saved.type,'PAID_EXTERNALLY');
  assert.equal(saved.assignBlocked,true);assert.equal(saved.paymentConfirmed,true);
  assert.equal(p.renderVals().blockedPanel,false);
});

test('audit shows blocked seat and reason, supports searching seat numbers, and releases the linked trip seat', async () => {
  let released;
  const p = admin({admin:{unblockSeat:async(...args)=>{released=args;}}});
  p.state.section='Audit';p.state.auditQuery='2A';
  p.state.data.auditRows=[{id:'123',action:'seat.blocked',entityType:'trip_seat',seatNumber:'2A',tripId:'T1',
    departureAt:iso(Date.now()+48*H),occurredAt:iso(Date.now()),origin:'Woxsen',destination:'Miyapur',reason:'Reserved for customer',canReleaseSeat:true}];
  p._loadSection=async()=>{};p._reloadTrips=async()=>{};
  const row = p.renderVals().auditRows[0];
  assert.match(row.action,/Seat 2A/);assert.equal(row.reason,'Reserved for customer');assert.equal(row.canRelease,true);
  row.onRelease();p.renderVals().onReasonValue({target:{value:'Reservation cancelled'}});
  await p.renderVals().confirmReason();
  assert.deepEqual(released,['T1','2A','Reservation cancelled','123']);
});


test('switching trips clears the previous seat map and selected blocked seat before loading', () => {
  const p = blockedSeatPage();
  p.state.blockedPick={tripId:'T1',seatNumber:'2A'};
  p.state.data.allTrips.push({...p.state.data.allTrips[0],id:'T2'});
  let requested;
  p._loadSeatMap=id=>{requested=id;};
  p.renderVals().tripRows[1].onSeats();
  assert.equal(requested,'T2');assert.equal(p.state.blockedPick,null);assert.equal(p.state.data.seatMap,null);
  assert.deepEqual(p.renderVals().adminSeats,[]);
});

test('passenger library groups by letter, sorts by next trip, pages long lists and opens bookings', () => {
  const p = admin({});
  p.state.section = 'Students';
  p.state.data.students = [
    {id: '1', name: 'ravi Kumar', email: 'r@x.in', studentId: 'WU2', bookings: 3, upcoming: 1, past: 2, nextTripAt: iso(Date.now() + 90 * H), emailVerified: true},
    {id: '2', name: 'Asha Rao', email: 'a@x.in', studentId: 'WU1', bookings: 1, upcoming: 1, past: 0, nextTripAt: iso(Date.now() + 40 * H), emailVerified: true},
    {id: '3', name: 'Anil', email: 'n@x.in', bookings: 0, upcoming: 0, past: 0, emailVerified: false},
  ];
  let v = p.renderVals();
  assert.deepEqual(v.studentGroups.map(g => [g.title, g.people.map(x => x.name)]), [['A', ['Anil', 'Asha Rao']], ['R', ['ravi Kumar']]]);
  assert.equal(v.nav.find(n => n.key === 'Students').label, 'Passengers');
  v.onStudentSort({target: {value: 'next'}});
  assert.deepEqual(p.renderVals().students.map(x => x.name), ['Asha Rao', 'ravi Kumar', 'Anil']);
  v.onStudentSort({target: {value: 'trips'}});
  assert.equal(p.renderVals().students[0].name, 'ravi Kumar');
  let went; p._go = s => { went = s; };
  p.renderVals().students[0].onBookings();
  assert.equal(went, 'Bookings'); assert.equal(p.state.query, 'r@x.in');
  p.state.data.students = Array.from({length: 70}, (_, i) => ({id: 'x' + i, name: 'P' + i, email: 'e', emailVerified: true}));
  v = p.renderVals();
  assert.equal(v.students.length, 50); assert.equal(v.moreStudents, 'Show 20 more');
  v.showMoreStudents();
  assert.equal(p.renderVals().students.length, 70); assert.equal(p.renderVals().moreStudents, '');
});

test('Trips shows its total, refunds on the way, and what the Dashboard leaves out', () => {
  const p = admin({});
  p.state.section = 'Trips';
  p.state.data.allTrips = [
    {id: 'a', status: 'OPEN', departureAt: iso(Date.now() + 5 * H), revenue: 518, refundPending: 259, booked: 2, capacity: 44},
    {id: 'b', status: 'DEPARTED', departureAt: iso(Date.now() - 30 * H), revenue: 259, refundPending: 0, booked: 1, capacity: 44},
  ];
  const v = p.renderVals();
  assert.match(v.tripsTotal, /777/);
  assert.match(v.tripsTotalNote, /259 of this is being refunded/);
  assert.match(v.tripsTotalNote, /259 from 1 departed trip not marked completed/);
  assert.match(v.tripRows.find(r => r.refundPending).refundPending, /259 being refunded/);
});
