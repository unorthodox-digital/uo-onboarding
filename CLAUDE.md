# uo-onboarding

Client onboarding pages for https://unorthodoxonboarding.com, served directly
from this repo. Tracked in Linear **UNO-570**.

Hosted on **Vercel** (project `uo-onboarding`, team `team-9698s-projects`).

**This repo is public**, and deliberately so: Vercel's Hobby plan will not deploy
a private organisation repo. Treat everything committed here as published, and
note that git history keeps every page ever added — removing one from the site
does not remove it from history.

## URL layout — read before adding pages

- Pages live at `deploy/uo-onboarding/<client-slug>/index.html`.
- Page names contain up to 128 lowercase ASCII letters, digits and hyphens,
  beginning with a letter or digit. Delivery and launch state can append their
  checklist suffix. The publish script rejects unsupported names.
- The publish directory is **`published`**, a generated mirror of **`deploy/uo-onboarding`** (`vercel.json` -> `outputDirectory`),
  so a page is served at
  `https://unorthodoxonboarding.com/<client-slug>/`. The `deploy/uo-onboarding/`
  prefix is **not** part of the public URL.
- Changing the publish directory relocates every existing client page and breaks
  links already sent to clients. Don't.

## Rules

- Each page is a self-contained Claude artifact bundled export (~464 KB, zero
  external requests). Never prettify, reformat, minify, or run a bundler over
  these files — they must stay byte-identical to what was exported.
- Never remove `.gitattributes` (`* -text`). It stops Windows checkouts from
  rewriting line endings and silently changing every deployed byte.
- Keep the original exports intact. Run `npm run build` before review. The publish
  script copies the tree with the same URL layout and adapts shared progress
  in the served copies only. New export formats need an adapter check.
- Clients use their existing public page links to read and save progress, submit
  their first CAPI token, and sign. The business has accepted that anyone with
  the link can perform those initial actions. Signed names and dates are preserved
  once saved. Only the authenticated team library can retrieve or replace a
  stored CAPI token. The client sees the masked suffix and saved date, if known.
- Keep independent production and preview storage secrets. PACK_ENCRYPTION_KEY
  should be 32 random bytes in hex. Preserve the storage key across deployments.
  Do not rotate it without migrating and verifying stored records.

## Functions

They live OUTSIDE the publish directory, so they deploy once and apply to every
client page - including pages published later. `/newpage` only ever writes under
`deploy/uo-onboarding/<slug>/`, so a publish cannot touch them.

Two differences that matter:

- **Preview isolation is done by pathname, not by store.** Netlify gave a
  deploy-scoped store; Vercel Blob has one store per project, so state is
  written to `state/<production|preview>/<slug>.json`. `api/remove-page.ts`
  must build that path the same way or it deletes nothing.
- **Strong consistency is `useCache: false`** on `get()`. Without it a read
  right after a tick can be up to a minute stale, which reads as a failed save.

Env vars needed on Vercel: `LIBRARY_PASSWORD`, `PACK_ENCRYPTION_KEY`, `GITHUB_TOKEN`, plus the Blob
store connected to the project (which injects `BLOB_STORE_ID` automatically).
