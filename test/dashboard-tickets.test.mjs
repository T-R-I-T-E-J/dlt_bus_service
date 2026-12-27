import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
globalThis.window ||= {};
const { DLT } = await import('../dlt-client.js');
const trip = { id: 'trip', departureAt: '2027-02-01T08:00:00Z', reportingAt: '2027-02-01T07:30:00Z', status: 'OPEN' };
const bookings = ['first','second'].map((id,i)=>({ id, code: `DLT-${i+1}`, status:'CONFIRMED', trip,
  unitPrice:320,totalAmount:640,payment:{status:'SUCCESS'},refunds:[],
  passengers:[{name:'Same Student',studentId:'SAME001',seatNumber:`${i+2}A`},{name:'Same Friend',studentId:'SAME002',seatNumber:`${i+2}B`}] }));
const passesFor = id => bookings.find(b=>b.id===id).passengers.map(p=>({...p,bookingCode:bookings.find(b=>b.id===id).code,qrToken:`demo-${id}-${p.seatNumber}`,fareShare:320,total:640,passStatus:'VALID',paymentStatus:'SUCCESS',departureAt:trip.departureAt,reportingAt:trip.reportingAt}));
function page(fetchPasses) {
  const source=readFileSync(new URL('../DLT Dashboard.dc.html',import.meta.url),'utf8').match(/<script[^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/)[1];
  class Logic {setState(update,done){Object.assign(this.state,typeof update==='function'?update(this.state):update);done?.();}}
  const api={...DLT,auth:{current:()=>({name:'Same Student',role:'STUDENT'})},boarding:{passesFor:fetchPasses}};
  const instance=new (new Function('DCLogic','DLT','window',source+'\nreturn Component;')(Logic,api,{DLT:api}))();
  Object.assign(instance.state,{ready:true,loading:false,activeBookingId:'first'});
  instance.state.data.bookings=bookings;
  return instance;
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));

test('choosing the second booking fetches its tickets even when passenger names and IDs repeat',async()=>{
  const calls=[];
  const p=page(async id=>{calls.push(id);return passesFor(id);});
  await p._loadPasses();
  p.renderVals().rows[1].onAction();
  await settle();
  assert.deepEqual(calls,['first','second']);
  assert.deepEqual(p._passes().map(x=>x.seatNumber),['3A','3B']);
  assert.equal(p.renderVals().paxSeat,'3A');
  p.renderVals().passengers[1].onPick();
  assert.equal(p.renderVals().paxSeat,'3B');
});

test('a late ticket response for the first booking cannot replace tickets from the second',async()=>{
  const pending={};
  const p=page(id=>new Promise(resolve=>{pending[id]=resolve;}));
  const old=p._loadPasses();
  p.state.activeBookingId='second';
  const current=p._loadPasses();
  pending.second(passesFor('second'));await current;
  pending.first(passesFor('first'));await old;
  assert.deepEqual(p._passes().map(x=>x.seatNumber),['3A','3B']);
});

test('old tickets are hidden as soon as another booking is selected',async()=>{
  const p=page(async id=>passesFor(id));
  await p._loadPasses();
  p.state.activeBookingId='second';
  assert.deepEqual(p._passes(),[]);
});

test('a booking-code deep link resolves that booking rather than falling back to the first',()=>{
  const p=page(async id=>passesFor(id));
  p.state.activeBookingId='DLT-2';
  assert.equal(p._activeBooking().id,'second');
});

test('ticket loading errors remain visible and can be retried',async()=>{
  let fail=true;
  const p=page(async id=>{if(fail)throw new Error('temporary');return passesFor(id);});
  await p._loadPasses();
  assert.match(p.renderVals().passClosedCopy,/couldn.t load/i);
  assert.equal(p.renderVals().canOpenPass,true);
  fail=false;p.renderVals().openPass();await settle();
  assert.equal(p._passes().length,2);
});

test('passengers cannot cancel here: they get a ready-typed WhatsApp message for the right booking',async()=>{
 const p=page(async id=>passesFor(id));p.state.activeBookingId='second';
 p.renderVals().openUpcomingReceipt();await settle();assert.equal(p._activeBooking().id,'first');
 p.state.activeBookingId='second';
 const v=p.renderVals(),next=new URL(v.cancelHref),open=new URL(v.passCancelHref);
 assert.equal(next.origin+next.pathname,'https://wa.me/919441583932');
 assert.match(next.searchParams.get('text'),/cancel my booking[\s\S]*Booking ID: DLT-1\nName: Same Student\nTrip: .*\nSeats: 2A, 2B/);
 assert.match(open.searchParams.get('text'),/Booking ID: DLT-2/);
 assert.doesNotMatch(next.searchParams.get('text'),/SAME001/,'no student ID in the message');
 assert.equal(v.confirmCancel,undefined);assert.equal(v.openUpcomingCancel,undefined);
 const html=readFileSync(new URL('../DLT Dashboard.dc.html',import.meta.url),'utf8');
 assert.doesNotMatch(html,/bookings\.cancel\(/);
});

test('one cancelled seat drops out of the trip and the message; a request cancellation is not called a cancelled trip',()=>{
 const p=page(async id=>passesFor(id));
 p.state.data.bookings=[{...bookings[0],passengers:bookings[0].passengers.map((x,i)=>({...x,boardingStatus:i?'CANCELLED':'NOT_BOARDED'}))},
  {...bookings[1],status:'CANCELLED_BY_DLT'}];
 const v=p.renderVals();
 assert.match(v.headline,/^1 seat on/);
 assert.match(new URL(v.cancelHref).searchParams.get('text'),/Seats: 2A\n/);
 assert.ok(!v.banners.some(b=>/Trip cancelled/.test(b.kicker)));
 p.state.filter='Cancelled';assert.equal(p.renderVals().rows[0].status,'Cancelled');
});

test('the next trip follows departure time rather than newest booking order',()=>{
 const p=page(async id=>passesFor(id));
 p.state.activeBookingId=null;
 p.state.data.bookings=[{...bookings[1],trip:{...trip,departureAt:'2029-02-01T12:00:00Z'}},{...bookings[0],trip:{...trip,departureAt:'2029-02-01T07:30:00Z'}}];
 assert.equal(p._activeBooking().id,'first');assert.equal(p.renderVals().upcomingCode,'DLT-1');
});
test('the ticket booking picker fetches that booking before showing its passes',async()=>{
 const p=page(async id=>passesFor(id));await p._loadPasses();
 p.renderVals().onPassBooking({target:{value:'second'}});await settle();
 assert.equal(p.renderVals().passBookingId,'second');assert.match(p.renderVals().passBookingOptions[1].label,/DLT-2/);
 assert.deepEqual(p._passes().map(x=>x.qrToken),['demo-second-3A','demo-second-3B']);
});

test('an unpaid retry cannot hide confirmed tickets for the same departure',()=>{
 const p=page(async id=>passesFor(id));p.state.activeBookingId=null;
 p.state.data.bookings=[{...bookings[1],id:'pending-retry',status:'PAYMENT_PENDING'},{...bookings[0]}];
 assert.equal(p._activeBooking().id,'first');assert.equal(p.renderVals().upcomingCode,'DLT-1');
});

test('a completed trip shows trip completed instead of opening or fetching boarding passes',async()=>{
 const calls=[];
 const p=page(async id=>{calls.push(id);return passesFor(id);});
 p.state.activeBookingId=null;
 p.state.data.bookings=[{...bookings[0],trip:{...trip,departureAt:'2026-11-27T12:00:00Z',status:'COMPLETED'}}];
 await p._loadPasses();
 const v=p.renderVals();
 assert.deepEqual(calls,[]);
 assert.deepEqual(p._passes(),[]);
 assert.equal(v.passOpen,false);
 assert.equal(v.passCompleted,true);
 assert.equal(v.passClosed,false);
 assert.equal(v.canOpenPass,false);
 assert.equal(v.completedHeading,'Trip has been completed');
 assert.equal(v.noUpcomingHeading,'No upcoming trip booked');
 assert.match(v.headline,/last trip has been completed/i);
 assert.match(v.completedMeta,/DLT-1/);
 assert.match(v.passBookingOptions[0].label,/completed$/);
 v.openCompletedReceipt();
 await settle();
 const afterReceipt=p.renderVals();
 assert.equal(afterReceipt.receiptOpen,true);
 assert.equal(afterReceipt.passOpen,false);
 assert.equal(afterReceipt.passCompleted,true);
});

test('switching from an upcoming trip to a completed trip hides the pass and shows trip completed',async()=>{
 const p=page(async id=>passesFor(id));
 p.state.data.bookings=[
   bookings[0],
   {...bookings[1],trip:{...trip,departureAt:'2026-11-27T12:00:00Z',status:'COMPLETED'}},
 ];
 await p._loadPasses();
 assert.equal(p.renderVals().passOpen,true);
 p.renderVals().onPassBooking({target:{value:'second'}});
 await settle();
 const v=p.renderVals();
 assert.deepEqual(p._passes(),[]);
 assert.equal(v.passOpen,false);
 assert.equal(v.passCompleted,true);
 assert.equal(v.completedHeading,'Trip has been completed');
});

test('a late pass response is discarded if the booking trip has completed',async()=>{
 let resolvePasses;
 const p=page(()=>new Promise(r=>{resolvePasses=r;}));
 const pending=p._loadPasses();
 p.state.data.bookings=[{...bookings[0],trip:{...trip,status:'COMPLETED'}}];
 resolvePasses(passesFor('first'));
 await pending;
 assert.deepEqual(p._passes(),[]);
 assert.equal(p.renderVals().passOpen,false);
 assert.equal(p.renderVals().passCompleted,true);
});

test('a trip the server reports as ended is completed even if staff never closed it',async()=>{
 const calls=[];
 const p=page(async id=>{calls.push(id);return passesFor(id);});
 p.state.activeBookingId=null;
 p.state.data.bookings=[{...bookings[0],trip:{...trip,departureAt:'2026-11-27T12:00:00Z',status:'BOARDING',ended:true}}];
 await p._loadPasses();
 const v=p.renderVals();
 assert.deepEqual(calls,[],'no pass is fetched for an ended trip');
 assert.equal(v.passOpen,false);
 assert.equal(v.canOpenPass,false);
 assert.equal(v.passCompleted,true);
 assert.match(v.passBookingOptions[0].label,/completed$/);
});

test('a trip still running (not ended) keeps its boarding pass',async()=>{
 const calls=[];
 const p=page(async id=>{calls.push(id);return passesFor(id);});
 p.state.activeBookingId=null;
 p.state.data.bookings=[{...bookings[0],trip:{...trip,status:'BOARDING',ended:false}}];
 await p._loadPasses();
 assert.deepEqual(calls,[bookings[0].id]);
 assert.equal(p.renderVals().passCompleted,false);
});

test('a return trip shows its own direction, on screen and in the message',()=>{
 const p=page(async id=>passesFor(id));
 p.state.data.bookings=[{...bookings[0],trip:{...trip,origin:'Miyapur Metro',destination:'Woxsen University'}}];
 const v=p.renderVals();
 assert.equal(v.nextRoute,'Miyapur → Woxsen');assert.equal(v.rows[0].route,'Miyapur → Woxsen');
 assert.match(new URL(v.cancelHref).searchParams.get('text'),/Trip: Miyapur to Woxsen, /);
});
