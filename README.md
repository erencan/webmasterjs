# Webmaster.js

**Your AI is now your webmaster.** Add one script to your existing website. Ask your AI to build a
feature, try it, and publish when you're ready.

> Early development. Not on npm yet. What works today: building widgets in a folder, publishing them
> to a static folder, switching them off, and rolling back. Planned: a local panel with preview, an
> MCP server, S3-compatible hosting, signed releases and a free managed CDN.

## Try the demo shop

Needs Node 22.18 or later.

```sh
npm install
npm run build
node dist/cli.js loader --dir examples/store/webmaster
npm run example
```

Open http://localhost:4173/products/vase. In a second terminal, publish the shipping bar and reload:

```sh
node dist/cli.js publish shipping-bar --dir examples/store/webmaster
```

Change the text in `examples/store/webmaster/widgets/shipping-bar/widget.json`, publish again, then
go back:

```sh
node dist/cli.js rollback shipping-bar --dir examples/store/webmaster
```

The shop's own HTML never changes. Run `node dist/cli.js --help` for every command.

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
- Publishing asks a person to type `yes` in a terminal, and publishes exactly the files that were
  shown. This is a guard against accidents, not against a program that controls your terminal.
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
