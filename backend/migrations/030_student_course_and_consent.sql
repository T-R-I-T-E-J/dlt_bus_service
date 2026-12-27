-- 030 · a student's course and year of study, and a record of consent.
--
-- Course and year are chosen from dropdowns (domain/courses.ts holds the list) and are
-- required at sign-up and when a student saves their profile. They are
-- nullable here because accounts made before this have neither until the
-- student next books or edits their details. Additive: no existing row changes.

BEGIN;

ALTER TABLE student_profiles
  ADD COLUMN course     text,
  ADD COLUMN study_year smallint CHECK (study_year BETWEEN 1 AND 6);

-- One row each time a student agrees to the privacy notice: which wording, when,
-- and when they withdrew. Rows are never deleted: they are the proof of consent
-- (DPDP Act 2023, s.6). Agreeing includes the "I am 18 or older" declaration.
CREATE TABLE privacy_consents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id),
  notice_version varchar(20) NOT NULL,
  given_at       timestamptz NOT NULL DEFAULT now(),
  withdrawn_at   timestamptz
);
CREATE INDEX privacy_consents_active_idx ON privacy_consents (user_id) WHERE withdrawn_at IS NULL;
GRANT SELECT, INSERT, UPDATE ON privacy_consents TO dlt_app;

INSERT INTO schema_migrations (filename) VALUES ('030_student_course_and_consent.sql');

COMMIT;
