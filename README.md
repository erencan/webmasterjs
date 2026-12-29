# Webmaster.js

**Your AI is now your webmaster.** Add one script to your existing website. Ask your AI to build a
feature, try it, and publish when you're ready.

> Early development. Not on npm yet. What works today: drafting with Claude Code or by hand, previews
> on the real site, a local approval panel, publishing to a static folder, switching off and rolling
> back. Planned: S3-compatible hosting, signed releases and a free managed CDN.

## Try it on the demo shop

Needs Node 22.18 or later, and Chrome, Edge or Chromium for previews.

```sh
npm install
npm run build
node dist/cli.js loader --dir examples/store/webmaster
npm run example
```

Keep that running and open http://localhost:4173/products/vase. In a second terminal, connect Claude
Code from this folder and start it:

```sh
claude mcp add webmasterjs -- node "$PWD/dist/cli.js" mcp --dir "$PWD/examples/store/webmaster"
claude
```

Ask for something:

> Use webmasterjs. Publish the shipping bar on product pages, but make it black and say "Free
> shipping over $40". Show me first.

Claude opens a separate browser window with the draft. Say what to change, then ask it to publish.
Your browser opens an approval page that shows exactly what will change. After you click Publish,
reload the shop. To go back, ask Claude or use the panel:

```sh
node dist/cli.js studio --dir examples/store/webmaster
```

Everything also works without an AI. Edit the files in `examples/store/webmaster/widgets` and run
`node dist/cli.js --help` for the commands.

## Writing a widget

A widget is a folder in `widgets/` with `widget.json`, `index.js` (or `index.ts`) and an optional
`style.css`.

```js
export default function mount({ config, signal, waitFor }) {
  const bar = document.createElement("div");
  bar.textContent = config.text;
  document.body.prepend(bar);
  return () => bar.remove();
}
```

- `config` is the `config` object from `widget.json`.
- `signal` is aborted when the widget is removed. Pass it to `addEventListener`.
- `waitFor(selector)` resolves when an element appears, or to `null` after 10 seconds.
- The returned function removes everything the widget added.

`paths` in `widget.json` decides where it runs. `*` matches anything, slashes included. In
single-page apps the widget is removed and mounted again whenever the path changes.

## What to know about safety

- **A widget has full access to the pages it runs on**, including form fields. Read what you approve.
- `exclude` in `webmaster.json` lists pages where nothing runs. Checkout, login and admin paths are
  excluded by default. The safest choice is not to add the script tag to those pages at all.
- Only a person can publish: with a click in the panel, or by typing `yes` in a terminal. What goes
  live is exactly what was shown, even if the draft changes meanwhile. The AI never receives the
  panel's sign-in link. This stops accidents and misled AIs. It cannot stop a program that already
  controls your computer.
- The panel only listens on your own computer. Previews run in a separate, empty browser profile and
  upload nothing.
- A draft can bundle npm packages, but no other files from your computer. Bundled packages are named
  in the approval page.
- The browser checks each widget file against the hash in the manifest. The manifest itself is **not
  signed yet**, so whoever can write to your hosting folder can change what runs on your site.
- If your site has a Content Security Policy, allow the hosting address in `script-src`,
  `style-src` and `connect-src`. The hosting address must send `Access-Control-Allow-Origin`.

## Development

```sh
npm run typecheck
npx playwright install chromium   # once
npm test
```

## License

[MIT](LICENSE)
