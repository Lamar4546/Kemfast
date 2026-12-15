# Kemlan quick loan application

A branded mobile-first QR landing page, four-part application form, and staff-only application dashboard. The form saves to Supabase. The dashboard is at `/admin.html`.

## Run locally

1. Install Node.js 20.19+ or 22.12+.
2. Run `npm install`.
3. Copy `.env.example` to `.env.local` and fill in the Supabase project URL and publishable/anon key.
4. Run `npm run dev` and open the printed local URL. Vite serves the dashboard at `/admin.html`.

## Set up Supabase

1. Create a Supabase project.
2. Open **SQL Editor**, paste and run [`supabase/schema.sql`](supabase/schema.sql).
3. In **Project Settings → API**, copy the Project URL and publishable key (or legacy anon key) into `.env.local`. Never put the service role key in this frontend.
4. Create the manager's account in **Authentication → Users**, then add its UUID to the `admin_users` allowlist using the SQL command at the bottom of `schema.sql`.
5. On Vercel, configure `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` for the frontend build. Also set `SUPABASE_URL` and `SUPABASE_ANON_KEY` for the server-side application submission endpoint. For staff invitations and private document uploads, add `SUPABASE_SECRET_KEY` as a server environment variable. Use the Supabase secret key (`sb_secret_...`) from **Project Settings → API Keys**. The older `SUPABASE_SERVICE_ROLE_KEY` is also supported. Never prefix a privileged key with `VITE_` or expose it in browser code.
6. Deploy to an HTTPS host. Set the QR code destination to `https://YOUR-DOMAIN/?source=qr` so only QR-tagged visits see the discount offer. Use the plain `/` URL for other traffic, `/admin.html` for administrators, and `/staff` for Desk 1, Desk 2, and Desk 3 staff. A QR visit cannot be identified reliably unless the QR destination includes this tag.

For any Supabase project, apply `supabase/schema.sql` and `supabase/desk-workflow.sql` first, then apply the workflow migrations in order. The migrations preserve application records. Applications missing required uploads are Incomplete; applications with all required uploads are Completed until a Desk 1 employee claims them, at which point they become Processing. Desk 1 records the client-relations verification report, and Desk 2 completes the credit and risk assessment before sending it to Admin. Both desk reports autosave after their corresponding migrations are applied. Admin makes the final decision; approved applications go to Desk 3 for agreement preparation and disbursement. Desk 1 can transfer applications while required documents are missing; the status remains Incomplete until all required uploads are received. Deleted applications are soft-deleted into an audit page rather than permanently removed. Approved, Rejected, Fraud, Cancelled, Disbursed, and Deleted pages are available to all desk logins. Applicants can submit without uploads.

For ExifTools metadata screening, add `EXIFTOOLS_API_KEY` as a server-only Vercel environment variable. Never prefix it with `VITE_`. The Dashboard's “Check metadata” action appears for Admin, Desk 1, and Desk 2. The app stores a small screening summary in `application_document_checks`; it does not automatically mark a file as fraud. ExifTools' published API extracts file metadata and checks embedded Content Credentials; the site's PDF Edit Checker describes edit clues but does not document a dedicated API endpoint. This is metadata screening, not proof that a document is authentic or tampered with. Uploaded documents are sent to ExifTools for analysis; its site says copies are deleted after about 24 hours. Review the provider's current terms and privacy details before using this with real applicant files. After adding an environment variable, redeploy so the function receives it.

These changes preserve application rows. The timestamped files in `supabase/migrations/` are for GitHub integration and preview branches. The Admin can invite multiple employees to each desk. Desk lanes such as Desk 1A, Desk 1B, Desk 2A, and Desk 3A identify individual employees while everyone in the same numbered desk keeps the same features. Staff can claim unassigned work; handoffs select the receiving employee. Admins can reassign an application to any employee and monitor all desk work. The workflow remains Desk 1 intake, Desk 2 review and recommendation, Admin decision, then Desk 3 agreement and disbursement.

The browser's anon key is designed to be public. Row level security is what protects the records: unauthenticated visitors have insert permission only, while staff access is limited by the assigned desk and role. The admin login session is held in the current browser tab's session storage and is cleared when staff sign out. Invitation delivery depends on the Supabase Auth email provider and its configured templates. Desk 2 can record public-source research and an affordability recommendation; Desk 1 AI document/public-source review is available as an assisted draft; a live agreement template provider is not connected yet.

## Desk 1 AI-assisted evidence review
If Anthropic says the API key is not scoped to a workspace, copy the workspace ID from **Claude Console → Settings → Workspaces** and add it in Vercel as `ANTHROPIC_WORKSPACE_ID` for Production, then redeploy. The server sends it as Anthropic's `anthropic-workspace-id` header for Desk 1 AI reviews and Claude WhatsApp drafts.
In Vercel Production, set `ANTHROPIC_API_KEY` and optionally `ANTHROPIC_MODEL` (defaults to `claude-sonnet-5`), then deploy. Desk 1 can run the review for new or existing applications while they are at Desk 1 intake; no consent-column migration is required. It can read up to six PDF/JPG files (4 MB each, 12 MB combined), compare visible details with the application, and use Claude's web search tool. It saves a draft inside the existing Desk 1 verification report so Desk 2 can read and print it after handoff. Staff must verify every source and observation; the AI cannot make a loan decision or mark an application as fraud. It does not search private-life social content or use sensitive traits. A document clue is not proof of tampering. Vercel function duration is set to 120 seconds, subject to the maximum allowed by the project plan. Anthropic's web search tool and PDF input are documented in the [Claude web search guide](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/web-search-tool) and [PDF support guide](https://docs.anthropic.com/en/docs/build-with-claude/pdf-support).

## Form scope

The application follows the supplied DOCX and omits ID number, directions/landmarks, the employment end/contract question, extension fields, HR/payroll contact fields, other-income source and amount, living expenses, and the original section 6. It asks whether applicants have additional income and loans not recorded on their payslip. Section 8 is titled “Checklist of documents to submit.” Applicants can optionally upload up to eight PDF or JPG files (8 MB each); bank statements are PDF only. Uploads are never required to submit. Files are stored in the private Supabase bucket and listed by document type in the admin application details.

## Notes for deployment

- Verify the Terms and Privacy Policy destinations and approved consent wording with Kemlan before publishing.
- The app intentionally collects TRN and date of birth. Limit dashboard access to staff who need it, and set organization retention and deletion procedures before production use.
- Static hosting alone does not rate-limit public submissions. Add CAPTCHA or a server-side rate limit if the QR page receives spam.

## Central application status and desk ownership

After the existing migrations listed above, apply `supabase/migrations/20261208020000_central_status_and_ownership.sql` in the Supabase SQL Editor. It adds `current_desk` and `assigned_to`, backfills `current_desk` from the existing `assigned_desk`, and creates `application_status_history`. It does not copy or delete applications or rewrite their existing statuses. All later status changes pass through `set_application_status`; desk transfers update ownership without changing status. Existing `pending_approval` values are displayed and counted as Processing for compatibility.

Then apply `supabase/migrations/20261208030000_reconcile_incomplete_document_status.sql`. It audits and corrects active applications that have missing required uploads but still say Processing/New, returns those records to Desk 1 as Incomplete, and repairs active records whose workflow stage incorrectly says Complete. It does not delete applications or change applicant-entered details.

Apply `supabase/migrations/20261208040000_admin_manual_desk_routing.sql` to enable Admin reassignment to Desk 1, Desk 2, Desk 3, or Admin. Reassignment updates desk ownership and workflow stage, records the action in staff activity, and leaves application status unchanged. Desk 1 and Admin transfers to Desk 2 are allowed while documents are missing. Any authorized desk staff member may upload applicant documents through the staff application details.

The rollback companion is `supabase/rollback/20261208020000_central_status_and_ownership.sql`. It restores the prior upload-driven status trigger and desk visibility while deliberately retaining the added ownership columns and status history so rollback does not discard audit or assignment data. Apply the migration and rollback only in that order, in Supabase SQL Editor.

Rejected application emails are sent by the server endpoint `api/application-rejection-email.js` after Desk 1 or Admin records a rejection. Add `RESEND_API_KEY` and `EMAIL_FROM` to Vercel's server environment, and verify the sender domain in Resend before using production email. The endpoint uses `SUPABASE_URL` and `SUPABASE_ANON_KEY` (or the existing `VITE_` equivalents) with the signed-in staff session; no service-role secret is required for delivery tracking. Apply `supabase/migrations/20261209020000_rejection_email_delivery_rpc.sql` after the central status migration to grant the narrow delivery-state RPC. Resend's [email API](https://resend.com/docs/api-reference/emails/send-email) sends the message; its [idempotency key support](https://resend.com/docs/dashboard/emails/idempotency-keys) prevents duplicate sends on safe retries.


For the Admin controls, cross-desk workflow actions, and staff document uploads, apply `supabase/migrations/20261211010000_admin_overrides_and_staff_document_uploads.sql` after the Completed status migration. It preserves application and upload records. Admin can set any application status and operate the current Desk 1, Desk 2, or Desk 3 workflow from `/admin.html`. Any authorized desk login may upload a document for an application; the application must exist and not be deleted.

Apply `supabase/migrations/20261211020000_allow_incomplete_desk1_handoffs.sql` after the Admin controls migration. It removes the older database trigger that blocked Desk 1 transfers to Desk 2 when required documents were missing. Applications with missing uploads remain Incomplete, and staff can still request or add the missing files later.


Desk transfer notifications use `supabase/migrations/20261211030000_desk_transfer_notifications.sql`. Apply it after the other workflow migrations. It creates recipient-scoped notification records whenever application ownership moves to another desk or employee. The Admin and staff dashboards show unread badges, an in-app notification list, and a brief toast while open; notifications refresh every 15 seconds. Clicking a notification marks it read and opens the application.


## Applicant email automation

Apply `supabase/migrations/20261212010000_applicant_email_automation.sql` after the existing workflow, ownership, and document-upload migrations. It adds a transactional email queue and tracks each incomplete period; it does not delete applicant records or uploads. Status emails are queued when an application enters Processing or Fraud. Incomplete cases get one email reminder at each daily checkpoint, listing the missing required files with a secure upload link. On day four the system cancels the application and emails the applicant only if all three reminders were successfully sent and the required files are still missing.

In Vercel Production, configure `RESEND_API_KEY`, `EMAIL_FROM` (a verified Resend sender), `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `SUPABASE_ANON_KEY`, `PUBLIC_SITE_URL` (for example `https://form.kemlanfinancing.com`), and a long random `CRON_SECRET`. `vercel.json` runs `/api/cron/applicant-emails` daily at 14:00 UTC (9:00 a.m. Jamaica time); Vercel sends the configured cron secret as a Bearer authorization header. Scheduled functions run on the Production deployment. Deploy the code and migration before the automated flow can run.

Apply `supabase/migrations/20261212020000_repair_desk1_to_desk2_handoffs.sql` after the applicant email migration. It adds a dedicated Desk 1 to Desk 2 transfer RPC and disables the legacy required-document handoff guard. Transfers preserve the current application status, so Incomplete stays Incomplete.

Apply `supabase/migrations/20261212030000_desk2_submit_assessment_without_amount.sql` to let Desk 2 submit its completed assessment and recommendation directly to Admin without a maximum loan amount or separate review-notes field. Admin's approved-loan amount remains a separate decision.

Then apply `supabase/migrations/20261212040000_unblocked_desk_handoffs.sql` to make handoff notes and individual employee assignment optional, remove the required-document handoff guard, and let Desk 1 and Desk 2 transfer directly from an unassigned desk queue. Desk 1 uses a client-relations verification report and Desk 2 uses a streamlined credit and risk assessment; both reports are optional and do not block handoffs. Admin can route applications to any desk queue without selecting an employee. This migration changes workflow functions and UI behavior, but does not delete or rewrite application records or documents.

Public application form fields autosave in the current browser session for up to seven days. Uploaded files are not stored in the browser draft and must be selected again if the form is resumed. Desk assessment reports are saved securely in Supabase after their migrations are applied.


Apply supabase/migrations/20261212050000_desk2_assessment_autosave.sql after the unblocked handoffs migration. Desk 2 assessment fields autosave to the existing desk2_assessment JSON column without changing application status or routing. Drafts are restored from Supabase after sign-out and sign-in, and Admin can see the saved assessment when the application reaches Admin. Autosave is optional and does not block sending the application to Admin. The migration adds a permission-checked autosave RPC and marks a saved draft as sent when Desk 2 hands the application to Admin. It does not delete or rewrite applications or applicant-submitted data.

Apply supabase/migrations/20261212060000_desk1_verification_autosave.sql after the Desk 2 autosave migration. It adds the nullable `desk1_verification_report` JSON column and a role-checked RPC for Desk 1 report autosave, then stamps a saved report when an application is handed to Desk 2. This is additive and does not change existing application rows, statuses, or applicant data. Desk 1's verification report is printable with the application record and missing uploads do not block handoff. Transfer alerts appear briefly at the screen edge for new notifications; the navbar bell retains the notification history.
