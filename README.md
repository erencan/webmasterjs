# Webmaster.js

**Your AI is now your webmaster.** Add one script to your existing website. Ask your AI to build a
feature, try it, and publish when you're ready.

> **Not on npm yet.** The first release is being prepared, so the commands below do not work until then.

[Website](https://webmasterjs.com) · [Terms](https://webmasterjs.com/terms) · [Privacy](https://webmasterjs.com/privacy) · [Report abuse](https://webmasterjs.com/report)

## Set up with one prompt

Paste this into an AI coding tool that can run commands on your computer, such as Claude Code, Codex
or Cursor. Change the address and the last sentence:

> Run `npx -y webmasterjs guide` and follow it. My site is https://example.com. Add a thin reading
> progress bar to blog posts.

1. The AI looks at your site, writes the feature and opens a preview that only you see.
2. It adds one script tag to your site, or gives you the tag to paste. This happens once.
3. A page opens in your browser and shows exactly what will change. Only your click there publishes.

After that, new features and changes need no deploy, and you can switch them off or go back to an
older version.

You need Node 22.18 or later, and Chrome, Edge or Chromium for previews. A chat that cannot run
commands, like claude.ai or ChatGPT in the browser, cannot do this.

## Commands

Everything also works by hand. Add `--dir <folder>` when the project is not in the current folder.

```sh
npx webmasterjs init --origin https://example.com   # makes the project, prints the script tag
npx webmasterjs new hello                           # makes widgets/hello
npx webmasterjs preview hello --path /              # shows it on your real site, only to you
npx webmasterjs publish hello                       # asks for your approval, then it is live
npx webmasterjs rollback hello
npx webmasterjs studio                              # the local panel
npx webmasterjs --help
```

To give Claude Code the tools directly, run the `claude mcp add` command that the panel shows under
Setup.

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

## The free CDN

This is the default. Add the tag to your home page, then publish. The
[terms of use](https://webmasterjs.com/terms) apply. There is no account: the tag proves the site is
yours. The CDN cannot change your code, because your loader only runs releases signed by your key. It
has limits per site, and it can stop. You can move to your own hosting at any time: your widgets and
their history are files in your project. How it works is in [service/](service/README.md).

The panel and the CLI show messages from the free CDN, for example when you are near a limit. You can
leave an email address for such notices. That is optional: [what is stored](https://webmasterjs.com/privacy).

## Host the files yourself

Any S3-compatible service with conditional writes works, such as Amazon S3 or Cloudflare R2. The
bucket needs a public address and a CORS rule that allows `GET` from your site.

```sh
webmasterjs init --origin https://example.com --public-url https://static.example.com \
  --bucket my-widgets --endpoint https://ACCOUNT_ID.r2.cloudflarestorage.com
webmasterjs credentials   # asks for the access key, needs read, write and list
webmasterjs loader        # uploads the loader and prints your script tag
webmasterjs doctor        # checks what visitors can reach
```

To write to a folder that you deploy yourself, use `--out <folder>` instead of `--bucket` and
`--endpoint`. Then a change is live after your next deploy.

**Back up your signing key** with `webmasterjs key backup <file>`. It is stored in
`~/.config/webmasterjs`, outside your project. Without it you cannot publish. You can make a new one
with `webmasterjs key new`, but then the script tag on your site has to be replaced.

## What to know about safety

- **A widget has full access to the pages it runs on**, including form fields. Read what you approve.
- `exclude` in `webmaster.json` lists pages where nothing runs. Checkout, login and admin paths are
  excluded by default. The safest choice is not to add the script tag to those pages at all.
- Only a person can publish: with a click in the panel, or by typing `yes` in a terminal. A
  command run without a terminal opens the panel instead. What goes live is exactly what was shown, even if the draft changes meanwhile. The AI never receives the
  panel's sign-in link. This stops accidents and misled AIs. It cannot stop a program that already
  controls your computer.
- The panel only listens on your own computer. Previews run in a separate, empty browser profile and
  upload nothing.
- A draft can bundle npm packages, but no other files from your computer. Bundled packages are named
  in the approval page.
- **Releases are signed on your computer.** The script tag carries your public key and pins the loader
  with an integrity value. The loader refuses anything you did not sign, so someone who can only
  write to your hosting can stop your widgets, but cannot run their own code.
- What signing does not cover: a stolen signing key, a changed script tag, or bad code you approved.
  A first-time visitor can be given an older release of yours. Returning visitors refuse it.
- Signatures are only checked on `https` pages (and `localhost`). Widgets do not run on plain `http`.
- If your site has a Content Security Policy, allow the hosting address in `script-src`,
  `style-src` and `connect-src`. The hosting address must send `Access-Control-Allow-Origin`.

## Development

```sh
npm install
npm run typecheck
npx playwright install chromium   # once
npm test
```

### Demo shop

From a clone:

```sh
npm install
npm run build
npm run example
```

The first start creates a site with its own signing key. Keep it running and open
http://localhost:4173/products/vase. In a second terminal, connect Claude Code from this folder and
start it:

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

## License

The code is under the [MIT license](LICENSE).

The Webmaster.js logo and the robot mascot are not. The logo appears on the website, in `site/`, and
in the local panel, in `src/studio/` and the npm package. The robot appears only on the website,
including in the pictures `robot.webp`, `robot2.webp`, `ball.webp`, `ball2.webp` and `share.jpg` in
`site/img/`. All rights to them are reserved. You may show them unchanged to refer to this project,
and keep them in a copy of this repository or the npm package that you use or work on. If you publish
your own version of the website or the tool, replace them.

The panel includes the fonts Host Grotesk and Inter, under the SIL Open Font License. Its text is in
`dist/studio/FONT-LICENSES.txt`.

Logos of other products, such as GitHub and Claude, belong to their owners.
