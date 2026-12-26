# FiguredOS

FiguredOS is an enquiry-management and counselling coordination MVP for service and education businesses.

## Current workspace scope
- Private password-protected workspace
- Enquiry capture and searchable lead list
- Lead qualification score (transparent rule-based score)
- Pipeline stages: new, contacted, qualified, follow-up, counselling, enrolled, lost
- Follow-up date scheduling, overdue visibility, and a durable follow-up queue
- Dashboard metrics, activity history, and pipeline/source reporting
- Counselling session scheduling and status tracking
- Client-managed team accounts with admin, manager, and counsellor roles
- Counsellor lead assignment scoping
- Consent capture for email and WhatsApp contact
- Optional scheduled SMTP email and WhatsApp Cloud API delivery worker (disabled until explicitly enabled and credentials are configured)
- Google Calendar OAuth, counselling event creation and Google Meet link generation after client authorisation

## Run locally
1. Install Node.js 20 or later.
2. Run `npm install`.
3. Create a PostgreSQL database.
4. Set `DATABASE_URL`, `WORKSPACE_SETUP_TOKEN`, and `SESSION_SECRET`.
5. Run `npm start`.
6. Open http://localhost:10000.

## Required environment variables
- `DATABASE_URL`: PostgreSQL connection string (Neon supported).
- `WORKSPACE_SETUP_TOKEN`: a temporary, high-entropy one-time code used by the client's designated administrator to claim the workspace. Share it through a secure channel, then remove it from the hosting environment after setup. It is not a normal login password.
- `SESSION_SECRET`: long random string used to sign the session cookie; mandatory in production.
- `FOLLOWUP_AUTOMATION_ENABLED`: set to `true` only after the client approves outbound automation and delivery tests pass. Defaults to disabled.
- SMTP: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, optional `SMTP_FROM`.
- WhatsApp Cloud API: `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, optional `WHATSAPP_API_VERSION`, `WHATSAPP_TEMPLATE_NAME`, and `WHATSAPP_TEMPLATE_LANGUAGE`. Use a Meta-approved template for business-initiated messages outside the customer-service window.
- Google Calendar OAuth: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` (exact callback: `https://your-host/api/integrations/google/callback`), and `INTEGRATION_ENCRYPTION_KEY` (a securely generated 32-byte key encoded as 64 hexadecimal characters). OAuth refresh tokens are encrypted at rest.

## Client ownership and access
- The first administrator is created by the client using the one-time workspace setup flow. There is no permanent developer-owned application password.
- The client administrator creates and manages employee accounts inside the workspace.
- Developer maintenance access stays separate, through the source repository and hosting project with separately granted permissions. Do not use a client employee account for development.
- Email, WhatsApp and Calendar integrations must use the client organisation's own business accounts and credentials. Never ask the client to send passwords or API secrets in chat.
- `NODE_ENV`: set to `production` on hosted deployments.
- `PORT`: hosting platform supplies this automatically.

## Operational boundaries
- Email delivery uses SMTP when configured. WhatsApp delivery uses the Meta Cloud API when configured. The queue worker is off by default and checks recorded channel consent again at send time.
- Google Calendar OAuth and event/Meet creation are implemented. They remain inactive until the deployment administrator configures the OAuth client and encryption key and the client's administrator authorises the business Google account.
- Zoho CRM integration is intentionally deferred until after the commercial agreement and review of the client's configuration.
- Before enabling outbound delivery, test with an internal recipient, verify sender identity, consent records, provider policies, message templates, and failure handling.

## Important integration note
Zoho CRM integration is not implemented in this MVP. The app is structured so a Zoho sync layer can be added after reviewing the client's Zoho modules, fields, permissions and workflow requirements. Do not represent the integration as live until it has been configured and tested.

## Deployment
Designed for a Node web service on Render with a managed PostgreSQL database such as Neon. Configure the environment variables in the hosting dashboard; never commit credentials to Git.