# FiguredOS

FiguredOS is an enquiry-management and counselling coordination MVP for service and education businesses.

## Current MVP scope
- Private password-protected workspace
- Enquiry capture and searchable lead list
- Lead qualification score (transparent rule-based score)
- Pipeline stages: new, contacted, qualified, follow-up, counselling, enrolled, lost
- Follow-up date scheduling and overdue visibility
- Dashboard metrics and activity history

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
- `SESSION_SECRET`: long random string used to sign the session cookie.

## Client ownership and access
- The first administrator is created by the client using the one-time workspace setup flow. There is no permanent developer-owned application password.
- The client administrator creates and manages employee accounts inside the workspace.
- Developer maintenance access stays separate, through the source repository and hosting project with separately granted permissions. Do not use a client employee account for development.
- Email, WhatsApp and Calendar integrations must use the client organisation's own business accounts and credentials. Never ask the client to send passwords or API secrets in chat.
- `NODE_ENV`: set to `production` on hosted deployments.
- `PORT`: hosting platform supplies this automatically.

## Important integration note
Zoho CRM integration is not implemented in this MVP. The app is structured so a Zoho sync layer can be added after reviewing the client's Zoho modules, fields, permissions and workflow requirements. Do not represent the integration as live until it has been configured and tested.

## Deployment
Designed for a Node web service on Render with a managed PostgreSQL database such as Neon. Configure the environment variables in the hosting dashboard; never commit credentials to Git.