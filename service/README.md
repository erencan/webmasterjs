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

Run it again after every release, before publishing to npm, so the new loader is on the CDN.
The first run writes the database id into `wrangler.jsonc`. Commit that.

Two optional rules in the dashboard keep costs down:

- **Cache rule** for `cdn.webmasterjs.com`: eligible for cache, use the origin's cache headers. The
  edge then answers for `manifest.json` for up to a minute, and a publish takes that long to show.
- **Rate limiting rule** for `api.webmasterjs.com`: for example 60 requests per 10 seconds per
  address.

## Limits

Per site: 5 MB, 512 KB per file, 200 uploads a day, 40 widgets. Limits are in `worker.ts`. For the
whole service: `MAX_SITES` and `MAX_NEW_SITES_PER_DAY` in `wrangler.jsonc`.

## Take a site down

```sh
npx wrangler d1 execute webmasterjs --remote --command "UPDATE sites SET blocked = 1 WHERE id = 'SITE_ID'"
npx wrangler r2 object delete webmasterjs-cdn/sites/SITE_ID/manifest.json --remote
```

The first command stops new uploads. The second stops every widget on the site.
