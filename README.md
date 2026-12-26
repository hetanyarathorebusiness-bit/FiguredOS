# FiguredOS

FiguredOS is an enquiry-management and counselling coordination MVP for service and education businesses.

## Current MVP scope
- Private password-protected workspace
- Enquiry capture and searchable lead list
- Lead qualification score (transparent rule-based score)
- Pipeline stages: new, contacted, qualified, follow-up, counselling, enrolled, lost
- Follow-up date scheduling and overdue visibility
- Counselling appointment scheduling, mode and session notes
- Assign enquiries to a counsellor or team owner
- Dedicated counselling schedule view
- Pipeline and enquiry-source reporting with monthly activity
- Editable enquiry records and activity history
- Responsive layout for desktop and mobile

## Run locally
1. Install Node.js 20 or later.
2. Run `npm install`.
3. Create a PostgreSQL database.
4. Set `DATABASE_URL`, `APP_PASSWORD`, and `SESSION_SECRET`.
5. Run `npm start`.
6. Open http://localhost:10000.

## Required environment variables
- `DATABASE_URL`: PostgreSQL connection string (Neon supported).
- `APP_PASSWORD`: workspace sign-in password.
- `SESSION_SECRET`: long random string used to sign the session cookie.
- `NODE_ENV`: set to `production` on hosted deployments.
- `PORT`: hosting platform supplies this automatically.

## Important integration note
Zoho CRM syncing is intentionally deferred until the client provides access and confirms their modules, fields, permissions and workflow requirements. Do not represent the integration as live until it has been configured and tested. Team assignment is currently a workspace-level owner field; individual team logins and role-based permissions are not implemented. Email, WhatsApp and calendar-provider connections are not active until the client authorises and supplies the required access.

## Deployment
Designed for a Node web service on Render with a managed PostgreSQL database such as Neon. Configure the environment variables in the hosting dashboard; never commit credentials to Git.