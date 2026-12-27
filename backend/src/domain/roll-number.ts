/* DLT · domain/roll-number.ts
 *
 * The Woxsen Roll Number, e.g. 25WU0101168:
 *   25    year of admission
 *   WU    the university
 *   010   course code (0X0)
 *   1168  the student's own number within that year
 * dlt-client.js carries the same rule for inline errors; this one decides. */

const ROLL_NUMBER = /^2\dWU0\d0\d{4}$/;

export const ROLL_NUMBER_HELP = 'Enter a valid Roll Number, like 25WU0101168';

/** The one stored form: capitals, no spaces or dashes. Null when it is not a
 *  Roll Number. */
export function rollNumber(value: string | null | undefined): string | null {
  const v = (value ?? '').replace(/[\s-]/g, '').toUpperCase();
  return ROLL_NUMBER.test(v) ? v : null;
}
