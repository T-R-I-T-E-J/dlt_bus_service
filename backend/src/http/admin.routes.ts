/* DLT · http/admin.routes.ts — the operations HTTP boundary.
 *
 * Thin by design: parse, authorize, call the domain, serialize. Not one business
 * rule lives here.
 *
 * EVERY route carries requirePermission, which checks the role stored in the
 * DATABASE against the session — never a role, flag or scope from the request.
 * A client that posts {"role":"SUPER_ADMIN"} changes nothing, because nothing
 * reads it.
 *
 * WRITTEN, NOT EXECUTED.
 */

import { Router, type Request } from 'express';
import { z } from 'zod';
import * as admin from '../domain/admin.ts';
import * as polls from '../domain/polls.ts';
import { readAudit } from '../domain/audit.ts';
import { invalidatePublicTripCache } from '../domain/cache.ts';
import { requireAuth, requirePermission } from './auth.routes.ts';

const router = Router();
const UUID = z.string().uuid();
const SEAT = z.string().regex(/^\d{1,2}[A-D]$/i);
const REASON = z.string().min(4).max(500);

/* The actor is built from the SESSION only. This function is the reason a
 * tampered body cannot escalate: req.body is never consulted for identity. */
const actorOf = (req: Request): admin.Actor =>
  ({ userId: req.session!.userId, role: req.session!.role, ip: req.ip });

/* Scoped to /admin: this router is mounted at '/api', so an unscoped
 * router.use() also guarded every route registered AFTER it on that mount —
 * /api/health answered 401 for that reason. All 21 routes below are /admin/*,
 * so every one of them still passes through requireAuth (and its own
 * requirePermission); nothing is relaxed. */
router.use('/admin', requireAuth);

/* ---------------------------------------------------------------- today */

router.get('/admin/today', requirePermission('trip.read'), async (req, res, next) => {
  try { res.json(await admin.today(actorOf(req))); } catch (e) { next(e); }
});

router.get('/admin/dashboard', requirePermission('trip.read'), async (req, res, next) => {
  try { res.json(await admin.dashboardSummary(actorOf(req))); } catch (e) { next(e); }
});

router.get('/admin/alerts', requirePermission('booking.read'), async (req, res, next) => {
  try { res.json({ alerts: await admin.operationalAlerts(actorOf(req)) }); } catch (e) { next(e); }
});

/* ---------------------------------------------------------------- trips */

/* Every status, not just what a student may book — the Trips console's own
 * listing. Registered before /admin/trips/:id/... below only by convention;
 * Express does not confuse a literal 'affected'/'publish'/'status' suffix
 * with the :id segment either way. */
router.get('/admin/trips', requirePermission('trip.read'), async (req, res, next) => {
  try { res.json({ trips: await admin.listAllTrips(actorOf(req)) }); } catch (e) { next(e); }
});

router.get('/admin/routes', requirePermission('trip.read'), async (req, res, next) => {
  try { res.json({ routes: await admin.listRoutes(actorOf(req)) }); } catch (e) { next(e); }
});

router.get('/admin/trips/:id/validate', requirePermission('trip.read'), async (req, res, next) => {
  try { res.json(await admin.validateTripDraft(UUID.parse(req.params.id), actorOf(req))); }
  catch (e) { next(e); }
});

router.post('/admin/trips', requirePermission('trip.write'), async (req, res, next) => {
  try {
    const body = z.object({
      id: UUID.nullish(), routeId: UUID, vehicleId: UUID,
      departureAt: z.string().datetime(), price: z.coerce.number().int().min(0).max(100000),
    }).parse(req.body);
    const trip = await admin.saveTrip(body, actorOf(req));
    invalidatePublicTripCache();
    res.status(body.id ? 200 : 201).json({ trip });
  } catch (e) { next(e); }
});

router.post('/admin/trips/:id/publish', requirePermission('trip.publish'), async (req, res, next) => {
  try {
    const out = await admin.publishTrip(UUID.parse(req.params.id), actorOf(req));
    invalidatePublicTripCache();
    res.json(out);
  }
  catch (e) { next(e); }
});

router.post('/admin/trips/:id/status', requirePermission('trip.status'), async (req, res, next) => {
  try {
    const body = z.object({
      status: z.enum(['DRAFT', 'OPEN', 'BOOKING_CLOSED', 'BOARDING', 'DEPARTED', 'COMPLETED']),
      reason: REASON,
    }).parse(req.body);
    const out = await admin.setTripStatus(UUID.parse(req.params.id), body.status, body.reason, actorOf(req));
    invalidatePublicTripCache();
    res.json(out);
  } catch (e) { next(e); }
});

router.post('/admin/trips/:id/cancel', requirePermission('trip.cancel'), async (req, res, next) => {
  try {
    const reason = REASON.parse(req.body?.reason);
    const out = await admin.cancelTrip(UUID.parse(req.params.id), reason, actorOf(req));
    invalidatePublicTripCache();
    res.json(out);
  } catch (e) { next(e); }
});

/* F-22: scoped to THIS trip. The prototype exported every passenger in the
 * system from the equivalent action. */
router.get('/admin/trips/:id/affected', requirePermission('report.export'), async (req, res, next) => {
  try {
    res.json({ passengers: await admin.affectedPassengers(UUID.parse(req.params.id), actorOf(req)) });
  } catch (e) { next(e); }
});

/* ---------------------------------------------------------------- seats */

router.post('/admin/trips/:id/seats/:seat/block', requirePermission('seat.block'),
  async (req, res, next) => {
    try {
      const reason = REASON.parse(req.body?.reason);
      const seat = await admin.blockSeat(
        UUID.parse(req.params.id), SEAT.parse(req.params.seat), reason, actorOf(req));
      invalidatePublicTripCache();
      res.json({ seat });
    } catch (e) { next(e); }
  });

router.delete('/admin/trips/:id/seats/:seat/block', requirePermission('seat.block'),
  async (req, res, next) => {
    try {
      const seat = await admin.unblockSeat(
        UUID.parse(req.params.id), SEAT.parse(req.params.seat), actorOf(req),
        req.body?.reason === undefined ? undefined : REASON.parse(req.body.reason),
        req.body?.expectedBlockEventId === undefined ? undefined : z.string().regex(/^\d+$/).parse(req.body.expectedBlockEventId));
      invalidatePublicTripCache();
      res.json({ seat });
    } catch (e) { next(e); }
  });

/* ---------------------------------------------------------------- vehicles */

router.get('/admin/vehicles', requirePermission('vehicle.read'), async (req, res, next) => {
  try { res.json({ vehicles: await admin.listVehicles(actorOf(req)) }); } catch (e) { next(e); }
});

router.post('/admin/vehicles', requirePermission('vehicle.write'), async (req, res, next) => {
  try {
    const body = z.object({
      id: UUID.nullish(),
      name: z.string().min(2).max(80),
      registration: z.string().min(6).max(20),
      rowCount: z.coerce.number().int().min(4).max(20).nullish(),
      status: z.enum(['AVAILABLE', 'MAINTENANCE', 'INACTIVE']).nullish(),
    }).parse(req.body);
    res.json({ vehicle: await admin.saveVehicle(body, actorOf(req)) });
  } catch (e) { next(e); }
});

/* ---------------------------------------------------------------- staff */

router.get('/admin/staff', requirePermission('staff.assign'), async (req, res, next) => {
  try { res.json({ staff: await admin.listStaff(actorOf(req)) }); } catch (e) { next(e); }
});

router.post('/admin/trips/:id/staff', requirePermission('staff.assign'), async (req, res, next) => {
  try {
    const body = z.object({ staffUserId: UUID, reason: z.string().max(500).optional() }).parse(req.body);
    res.json(await admin.assignStaff(UUID.parse(req.params.id), body.staffUserId, body.reason, actorOf(req)));
  } catch (e) { next(e); }
});

router.delete('/admin/trips/:id/staff/:userId', requirePermission('staff.assign'),
  async (req, res, next) => {
    try {
      res.json(await admin.unassignStaff(
        UUID.parse(req.params.id), UUID.parse(req.params.userId), actorOf(req)));
    } catch (e) { next(e); }
  });

/* ---------------------------------------------------------------- bookings */

router.get('/admin/bookings', requirePermission('booking.read'), async (req, res, next) => {
  try {
    const f = z.object({
      q: z.string().max(60).optional(), tripId: UUID.optional(),
      status: z.string().max(30).optional(),
      from: z.string().optional(), to: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
    }).parse(req.query);
    res.json({ bookings: await admin.findBookings(f, actorOf(req)) });
  } catch (e) { next(e); }
});

router.get('/admin/bookings/:id', requirePermission('booking.read'), async (req, res, next) => {
  try { res.json({ booking: await admin.bookingDetail(UUID.parse(req.params.id), actorOf(req)) }); }
  catch (e) { next(e); }
});

router.patch('/admin/bookings/:id/contact', requirePermission('booking.contact'),
  async (req, res, next) => {
    try {
      const body = z.object({ contactPhone: z.string().min(10).max(15), reason: REASON }).parse(req.body);
      res.json(await admin.updateBookingContact(
        UUID.parse(req.params.id), body.contactPhone, body.reason, actorOf(req)));
    } catch (e) { next(e); }
  });

/* Operations moves a booking to another departure. Staff only, reason required. */
router.post('/admin/bookings/:id/move', requirePermission('booking.move'),
  async (req, res, next) => {
    try {
      const body = z.object({ tripId: UUID, reason: REASON }).parse(req.body);
      const out = await admin.moveBooking(UUID.parse(req.params.id), body.tripId, body.reason, actorOf(req));
      invalidatePublicTripCache();
      res.json(out);
    } catch (e) { next(e); }
  });

/* ---------------------------------------------------------------- requests */

router.get('/admin/requests', requirePermission('notification.read'), async (req, res, next) => {
  try {
    const f = z.object({
      status: z.enum(['PENDING', 'NOTIFIED', 'APPROVED', 'REJECTED']).optional(),
      kind: z.enum(['GET_NOTIFIED', 'STUDENT_ID_CHANGE', 'ACCOUNT_DELETION']).optional(),
    }).parse(req.query);
    res.json({ requests: await admin.listRequests(f, actorOf(req)) });
  } catch (e) { next(e); }
});

/* F-13: the prototype wired this only for GET_NOTIFIED, so ID-change and
 * deletion requests could be read and never resolved. */
router.post('/admin/requests/:id/decide', requirePermission('notification.resolve'),
  async (req, res, next) => {
    try {
      const body = z.object({ decision: z.enum(['approve', 'reject']), reason: REASON }).parse(req.body);
      res.json(await admin.decideRequest(UUID.parse(req.params.id), body.decision, body.reason, actorOf(req)));
    } catch (e) { next(e); }
  });

/* ---------------------------------------------------------------- waitlist */

router.get('/admin/trips/:id/waitlist', requirePermission('waitlist.read'), async (req, res, next) => {
  try { res.json({ entries: await admin.listWaitlist(UUID.parse(req.params.id), actorOf(req)) }); }
  catch (e) { next(e); }
});

router.post('/admin/waitlist/:id/move-to-top', requirePermission('waitlist.reorder'),
  async (req, res, next) => {
    try {
      const reason = REASON.parse(req.body?.reason);
      res.json(await admin.moveWaitlistToTop(UUID.parse(req.params.id), reason, actorOf(req)));
    } catch (e) { next(e); }
  });

/* ---------------------------------------------------------------- reports */

const ReportKind = z.enum(['trips', 'revenue', 'bookings', 'passengers', 'boarding',
  'noshow', 'refunds', 'waitlist']);
const ReportFilter = z.object({
  tripId: UUID.nullish(), from: z.string().nullish(), to: z.string().nullish(),
  status: z.string().max(30).nullish(),
});

router.get('/admin/reports/:kind', requirePermission('report.read'), async (req, res, next) => {
  try {
    const kind = ReportKind.parse(req.params.kind);
    res.json({ report: await admin.report(kind, ReportFilter.parse(req.query), actorOf(req)) });
  } catch (e) { next(e); }
});

router.get('/admin/reports/:kind/export', requirePermission('report.export'),
  async (req, res, next) => {
    try {
      const kind = ReportKind.parse(req.params.kind);
      const out = await admin.exportReport(kind, ReportFilter.parse(req.query), actorOf(req));
      res.setHeader('content-type', 'text/csv; charset=utf-8');
      res.setHeader('content-disposition', `attachment; filename="${out.filename}"`);
      res.send(out.csv);
    } catch (e) { next(e); }
  });

/* ---------------------------------------------------------------- students */

router.get('/admin/students', requirePermission('student.read'), async (req, res, next) => {
  try {
    const q = z.string().max(80).optional().parse(req.query.q);
    res.json({ students: await admin.listStudents(actorOf(req), q ?? null) });
  } catch (e) { next(e); }
});

router.post('/admin/students/:id/reveal-emergency-contact',
  requirePermission('student.emergency.reveal'), async (req, res, next) => {
    try {
      const reason = REASON.parse(req.body?.reason);
      res.json({ contact: await admin.revealEmergencyContact(UUID.parse(req.params.id), reason, actorOf(req)) });
    } catch (e) { next(e); }
  });

/* ---------------------------------------------------------------- reviews */

router.get('/admin/reviews', requirePermission('feedback.read'), async (req, res, next) => {
  try { res.json({ reviews: await admin.listReviews(actorOf(req)) }); } catch (e) { next(e); }
});

router.post('/admin/reviews/:id/moderate', requirePermission('feedback.moderate'), async (req, res, next) => {
  try {
    const { action } = z.object({ action: z.enum(['hide', 'unhide', 'resolve']) }).parse(req.body);
    res.json(await admin.moderateReview(UUID.parse(req.params.id), action, actorOf(req)));
  } catch (e) { next(e); }
});

/* ---------------------------------------------------------------- payments
 *
 * Kept at the same restriction the console's own copy states ("Super Admin
 * only") — see domain/admin.ts's listPaymentsForReconciliation and migration
 * 016 for why this is payment.admin rather than the OPS_ADMIN-held
 * payment.read/payment.reconcile.
 */
router.get('/admin/payments', requirePermission('payment.admin'), async (req, res, next) => {
  try { res.json({ payments: await admin.listPaymentsForReconciliation(actorOf(req)) }); }
  catch (e) { next(e); }
});

/* ---------------------------------------------------------------- schedule poll */

router.get('/admin/polls/bus-time', requirePermission('poll.read'), async (req, res, next) => {
  try { res.json({ poll: await polls.busTimePollResults(actorOf(req)) }); }
  catch (e) { next(e); }
});

router.get('/admin/polls/bus-time/export', requirePermission('poll.read'), async (req, res, next) => {
  try {
    const out = await polls.exportBusTimePoll(actorOf(req));
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="${out.filename}"`);
    res.send(out.csv);
  } catch (e) { next(e); }
});

/* ---------------------------------------------------------------- audit */

router.get('/admin/audit', requirePermission('audit.read'), async (req, res, next) => {
  try {
    const f = z.object({
      entityType: z.string().max(40).optional(), entityId: z.string().max(64).optional(),
      actorId: UUID.optional(), action: z.string().max(60).optional(),
      from: z.string().optional(), to: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      cursor: z.string().max(32).optional(),
    }).parse(req.query);
    res.json(await readAudit(f));
  } catch (e) { next(e); }
});

/* There is deliberately NO delete route for audit_logs. Migration 001 revokes
 * DELETE and UPDATE on the table, so even an accidental endpoint could not
 * prune it. Admin Spec §9–§10: operational records are never deleted. */

export default router;
