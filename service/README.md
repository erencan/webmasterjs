# The free CDN

A Worker at `api.webmasterjs.com` accepts signed uploads. Visitors read files straight from an R2
bucket at `cdn.webmasterjs.com`, so a busy or broken Worker never affects live sites.

There are no accounts. A site registers once: the Worker looks for its script tag on its home page.
From then on, only the key in that tag can write to the site's folder. The Worker cannot change what
runs on a site either, because the loader checks every release against the same key.

## Deploy

```sh
npx wrangler login
npm run build
npm run deploy -- <zone id of webmasterjs.com>
```

Run it again after every release, before publishing to npm, so the new loader is on the CDN. `npm
publish` refuses while the loader is missing there.
The first run writes the database id into `wrangler.jsonc`. Commit that.

Two optional rules in the dashboard keep costs down:

- **Cache rule** for `cdn.webmasterjs.com`: eligible for cache, use the origin's cache headers. The
  edge then answers for `manifest.json` for up to a minute, and a publish takes that long to show.
- **Rate limiting rule** for `api.webmasterjs.com`: for example 60 requests per 10 seconds per
  address.

## The website

`site/` is the page at webmasterjs.com. It has no build step. `npm run deploy:site` uploads it.

`terms.html`, `privacy.html` and `report.html` describe what this service does: limits, what is stored,
log retention, takedowns. Change them, and their date, together with the code.

## Limits

Per site: 5 MB, 512 KB per file, 200 uploads a day, 40 widgets. Limits are in `worker.ts`. For the
whole service: `MAX_SITES` and `MAX_NEW_SITES_PER_DAY` in `wrangler.jsonc`.

## Talk to site owners

Messages appear in the panel and the CLI of every site on the free CDN, never to an AI tool. Sites
that host their own files do not contact this service and see nothing. Links only work when they go to
`webmasterjs.com` or this repository.

```sh
npx wrangler d1 execute webmasterjs --remote --command \
  "INSERT INTO messages (text, url) VALUES ('Text', 'https://webmasterjs.com/plans')"
```

Sites that used 80% of a limit see a message on their own. Set `UPGRADE_URL` in `wrangler.jsonc` to
add a link to it.

Owners can leave an address. `contacts.news_at` is empty unless they agreed to product news. Everyone
else may only get notices about limits and security. Nothing here sends email, and addresses are not
verified: confirm an address before sending news to it.

## Ask for something before the next publish

Off today. Any refused upload can carry a page that the person has to visit first, for example to
confirm an email address:

```json
{ "code": "action_needed", "error": "Confirm your email address first.", "url": "https://webmasterjs.com/confirm" }
```

Every released version understands this. The approval page stays open, shows the text with a link, and
publishing works from there once the service accepts the upload. Rules for using it:

- Only refuse writes (`PUT`, `POST`), never reads. Live widgets are not affected either way.
- `url` has to be on `webmasterjs.com`. An AI tool may see it, so opening it must not be enough to
  confirm anything.
- Update the terms, the privacy page and "No account" on the website first.

## Take a site down

```sh
npx wrangler d1 execute webmasterjs --remote --command "UPDATE sites SET blocked = 1 WHERE id = 'SITE_ID'"
npx wrangler r2 object delete webmasterjs-cdn/sites/SITE_ID/manifest.json --remote
```

The first command stops new uploads. The second stops every widget on the site.

To delete an address on request: `DELETE FROM contacts WHERE email = '...'`.
