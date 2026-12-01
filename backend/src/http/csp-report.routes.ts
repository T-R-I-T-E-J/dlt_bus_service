/* Content-Security-Policy violation reports (report-uri /api/csp-report).
 *
 * Browsers POST these while the policy is staged as Report-Only, so problems
 * show up in the server log before the policy is enforced. Anyone can post
 * here, so it is rate-limited, size-capped, never stored, and logs only the
 * directive, the blocked origin and the page path - no query strings (which
 * can carry tokens) and no request bodies. */
import { Router, type Request } from 'express';
import express from 'express';
import rateLimit from 'express-rate-limit';

const router = Router();

const throttle = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true,
  handler: (_req, res) => res.status(204).end() });   // over budget: drop silently

const parse = express.json({
  limit: '16kb',
  type: ['application/csp-report', 'application/reports+json', 'application/json'],
});

/** Origin only (scheme://host), or a keyword such as "inline" / "eval". */
function originOf(raw: unknown): string {
  const s = String(raw ?? '').slice(0, 300);
  if (!s) return '-';
  try { return new URL(s).origin; } catch { return s.replace(/[^a-z-]/gi, '').slice(0, 30) || '-'; }
}
/** Path only, without query string or fragment. */
function pathOf(raw: unknown): string {
  try { return new URL(String(raw ?? '')).pathname.slice(0, 120); } catch { return '-'; }
}

export function summariseCspReport(body: any): { directive: string; blocked: string; page: string } | null {
  const r = body?.['csp-report'] ?? (Array.isArray(body) ? body[0]?.body : body?.body) ?? null;
  if (!r || typeof r !== 'object') return null;
  const directive = String(r['effective-directive'] ?? r.effectiveDirective ?? r['violated-directive'] ?? '-')
    .replace(/[^a-z-]/gi, '').slice(0, 40) || '-';
  return { directive, blocked: originOf(r['blocked-uri'] ?? r.blockedURL), page: pathOf(r['document-uri'] ?? r.documentURL) };
}

router.post('/csp-report', throttle, parse, (req: Request, res) => {
  const s = summariseCspReport(req.body);
  if (s) console.warn(`[csp] directive=${s.directive} blocked=${s.blocked} page=${s.page}`);
  res.status(204).end();
});

/* A report that is too large or not JSON is the sender's problem, not a
 * server error: answer 413/400 here instead of the generic 500 path. */
router.use('/csp-report', (err: any, _req: Request, res: any, next: any) => {
  if (!err) return next();
  res.status(err.type === 'entity.too.large' || err.status === 413 ? 413 : 400).end();
});

export default router;
