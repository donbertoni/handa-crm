ALTER TABLE onboarding_invites ADD COLUMN revoked_by INTEGER REFERENCES users(id);
ALTER TABLE document_audit ADD COLUMN actor_invite INTEGER REFERENCES onboarding_invites(id);

DROP TRIGGER document_audit_submission_insert;
CREATE TRIGGER document_audit_submission_insert AFTER INSERT ON onboarding_submissions BEGIN
  INSERT INTO document_audit (subject, subject_id, event, actor_invite, at)
  VALUES ('submission', NEW.id, 'submitted', NEW.invite, NEW.submitted_at);
END;

DROP TRIGGER document_audit_invite_used;
CREATE TRIGGER document_audit_invite_used AFTER UPDATE OF used_at ON onboarding_invites
WHEN NEW.used_at IS NOT NULL AND OLD.used_at IS NULL BEGIN
  INSERT INTO document_audit (subject, subject_id, event, actor_invite, at)
  VALUES ('invite', NEW.id, 'used', NEW.id, NEW.used_at);
END;

DROP TRIGGER document_audit_invite_prepared;
CREATE TRIGGER document_audit_invite_prepared AFTER UPDATE OF gov_pdf ON onboarding_invites
WHEN NEW.gov_pdf IS NOT NULL BEGIN
  INSERT INTO document_audit (subject, subject_id, event, actor_invite)
  VALUES ('invite', NEW.id, 'prepared', NEW.id);
END;

CREATE TRIGGER document_audit_invite_revoked AFTER UPDATE OF revoked_at ON onboarding_invites
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
  INSERT INTO document_audit (subject, subject_id, event, actor, at)
  VALUES ('invite', NEW.id, 'revoked', NEW.revoked_by, NEW.revoked_at);
END;

CREATE TRIGGER document_audit_no_updates BEFORE UPDATE ON document_audit BEGIN
  SELECT RAISE(ABORT, 'document audit is append-only');
END;

CREATE TRIGGER document_audit_no_deletes BEFORE DELETE ON document_audit BEGIN
  SELECT RAISE(ABORT, 'document audit is append-only');
END;
