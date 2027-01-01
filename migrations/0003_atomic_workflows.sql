CREATE TABLE rights_backfill_runs (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  lease TEXT,
  expires INTEGER NOT NULL,
  state TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS recoveries_payment_reference_unique ON recoveries(payment_reference)
WHERE payment_reference IS NOT NULL AND TRIM(payment_reference) != '';

ALTER TABLE onboarding_submissions ADD COLUMN activated_by INTEGER REFERENCES users(id);
CREATE TRIGGER document_audit_submission_activated AFTER UPDATE OF account ON onboarding_submissions
WHEN OLD.account IS NULL AND NEW.account IS NOT NULL BEGIN
  INSERT INTO document_audit (subject, subject_id, event, actor)
  VALUES ('submission', NEW.id, 'activated', NEW.activated_by);
END;
