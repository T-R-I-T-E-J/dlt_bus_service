/* DLT · domain/courses.ts
 *
 * The courses a student can choose, with how many years each runs. From
 * woxsen.edu.in/admissions/program-fee and the programme pages, Dec 2026.
 * Woxsen gives no fixed length for a Ph.D.; "Other" covers older or new
 * programmes. dlt-client.js carries the same list for the dropdowns (a test
 * keeps the two equal); this one decides. */

import { AppError } from './errors.ts';

export const COURSES: ReadonlyArray<readonly [name: string, years: number]> = [
  ['B.Tech (CSE)', 4],
  ['B.Tech (CSE - AI & ML)', 4],
  ['B.Tech (Data Science)', 4],
  ['B.Tech (Blockchain, IoT & Cybersecurity)', 4],
  ['B.Tech ECE (VLSI Design & Technology)', 4],
  ['B.Tech EEE (EV Technology)', 4],
  ['BBA / BBA (Hons.)', 4],
  ['BBA + MBA (Integrated)', 5],
  ['BCA', 3],
  ['B.Des (Hons.)', 4],
  ['B.Arch', 5],
  ['B.Sc (Hons.)', 4],
  ['B.Sc in Sports Science', 3],
  ['BA (Hons.)', 4],
  ['BA LLB (Hons.)', 5],
  ['BBA LLB (Hons.)', 5],
  ['MBA (General)', 2],
  ['MBA (Business Analytics)', 2],
  ['MBA (Financial Services)', 2],
  ['MBA for Experienced Professionals', 2],
  ['M.Tech (AI & ML)', 2],
  ['M.Des (Product Design Innovation)', 2],
  ['M.Arch', 2],
  ['Ph.D. (Full-time)', 6],
  ['Ph.D. (Part-time)', 6],
  ['Other', 6],
];

export function courseAndYear(course: string | null | undefined, year: number | null | undefined) {
  const found = COURSES.find(([name]) => name === course);
  if (!found) throw new AppError('VALIDATION', 'Choose your course');
  if (!year || !Number.isInteger(year) || year < 1 || year > found[1])
    throw new AppError('VALIDATION', 'Choose your year of study');
  return { course: found[0], studyYear: year };
}
