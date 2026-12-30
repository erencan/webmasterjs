<p align="center">
  <a href="https://webmasterjs.com"><img src="https://raw.githubusercontent.com/erencan/webmasterjs/main/.github/readme/banner.webp" width="100%" alt="Webmaster.js: Your AI is now your webmaster. Ask for a feature, try it on your own site. Nothing goes live until you say yes."></a>
</p>

<p align="center">
  <a href="https://webmasterjs.com"><b>Website</b></a> &nbsp;·&nbsp;
  <a href="https://webmasterjs.com/#try">Demo</a> &nbsp;·&nbsp;
  <a href="https://webmasterjs.com/#ideas">40 ready prompts</a> &nbsp;·&nbsp;
  <a href="#what-to-know-about-safety">Safety</a> &nbsp;·&nbsp;
  <a href="https://github.com/erencan/webmasterjs/blob/main/CONTRIBUTING.md">Contributing</a>
</p>

# Webmaster.js

Webmaster.js lets the AI on your computer add features to a website you already have: a shipping bar, a
reading progress bar, a contact button. You add one script tag to your site, once. After that, new
features go live without a deploy, and you can undo each one.

It is free, open source and needs no account.

> **Not on npm yet.** The first release is being prepared, so the commands below do not work until then.

## Start with one prompt

Paste this into an AI coding tool that can run commands on your computer, such as Claude Code, Codex or
Grok Build (formerly Cursor). Change the address and the last sentence:

```text
Run `npx -y webmasterjs guide` and follow it. My site is https://example.com.
Add a thin reading progress bar to blog posts.
```

You need Node 22.18 or later, and Chrome, Edge or Chromium for previews. A chat that cannot run
commands, like claude.ai or ChatGPT in the browser, cannot do this.

<p align="center">
  <img src="https://raw.githubusercontent.com/erencan/webmasterjs/main/.github/readme/steps.webp" width="100%" alt="Three steps on an example shop: ask for a free shipping bar, look at a preview that only you see, publish it for everyone.">
</p>

1. **Ask.** The AI looks at your site, writes the feature and opens a preview that only you see.
2. **Look.** Try it on your real pages and say what to change. The first time, the AI also adds the
   script tag to your site, or gives it to you to paste.
3. **Publish.** A page opens in your browser and shows exactly what will change. Only your click there
   publishes.

Visitors get the change within about a minute. To undo it, switch the feature off or go back to an older
version.

## How it works

1. **On your computer**, a feature is a small folder of JavaScript and CSS, called a widget. When you
   publish, the release is signed with a private key that never leaves your computer.
2. **The hosting** only stores files: the free CDN, or your own.
3. **On your site**, the script tag starts a small loader. It checks the signature against the public
   key in the tag. If it does not match, nothing runs, and the rest of your page loads as usual.

Your widgets and their history are files in your project, so you can read, edit and move them.

## Commands

Everything also works by hand. Run the commands in the folder of the project, or add `--dir <folder>`.
If your AI did the setup, that folder is `webmaster`.

```sh
npx webmasterjs init --origin https://example.com   # makes the project, prints the script tag
npx webmasterjs new hello                           # makes widgets/hello
npx webmasterjs preview hello --path /              # shows it on your real site, only to you
npx webmasterjs publish hello                       # asks for your approval, then it is live
npx webmasterjs rollback hello                      # back to the version before
npx webmasterjs disable hello                       # switches it off, enable brings it back
npx webmasterjs doctor                              # checks what visitors can reach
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

## Hosting

### The free CDN

This is the default. Add the tag to your home page, then publish. The
[terms of use](https://webmasterjs.com/terms) apply. There is no account: the tag proves the site is
yours. The CDN cannot change your code, because your loader only runs releases signed by your key. It
allows 5 MB per site, and it can stop. You can move to your own hosting at any time: your widgets and
their history are files in your project. [How the CDN works](https://github.com/erencan/webmasterjs/blob/main/service/README.md).

The panel and the CLI show messages from the free CDN, for example when you are near a limit. You can
leave an email address for such notices. That is optional: [what is stored](https://webmasterjs.com/privacy).

### Your own hosting

Any S3-compatible service with conditional writes works, such as Amazon S3 or Cloudflare R2. The
bucket needs a public address and a CORS rule that allows `GET` from your site.

```sh
npx webmasterjs init --origin https://example.com --public-url https://static.example.com \
  --bucket my-widgets --endpoint https://ACCOUNT_ID.r2.cloudflarestorage.com
npx webmasterjs credentials   # asks for the access key, needs read, write and list
npx webmasterjs loader        # uploads the loader and prints your script tag
npx webmasterjs doctor        # checks what visitors can reach
```

To write to a folder that you deploy yourself, use `--out <folder>` instead of `--bucket` and
`--endpoint`. Then a change is live after your next deploy.

## Back up your signing key

```sh
npx webmasterjs key backup <file>
```

The key is stored in `~/.config/webmasterjs`, outside your project. Without it you cannot publish. You
can make a new one with `npx webmasterjs key new`, but then the script tag on your site has to be
replaced.

## What to know about safety

- **A widget has full access to the pages it runs on**, including form fields. Read what you approve.
- `exclude` in `webmaster.json` lists pages where nothing runs. Checkout, login and admin paths are
  excluded by default. The safest choice is not to add the script tag to those pages at all.
- Only a person can publish: with a click in the panel, or by typing `yes` in a terminal. A command
  run without a terminal opens the panel instead. What goes live is exactly what was shown, even if
  the draft changes meanwhile. The AI never receives the panel's sign-in link. This stops accidents and
  misled AIs. It cannot stop a program that already controls your computer.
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

## Contributing

[CONTRIBUTING.md](https://github.com/erencan/webmasterjs/blob/main/CONTRIBUTING.md) explains
how to run the tests and a demo shop on your computer. Found a bug? [Open an issue](https://github.com/erencan/webmasterjs/issues).

[Terms](https://webmasterjs.com/terms) · [Privacy](https://webmasterjs.com/privacy) · [Report abuse](https://webmasterjs.com/report)

## License

The code is under the [MIT license](https://github.com/erencan/webmasterjs/blob/main/LICENSE).

The Webmaster.js logo and the robot mascot are not. The logo appears on the website, in `site/`, and
in the local panel, in `src/studio/` and the npm package. The robot appears on the website, including
in the pictures `robot.webp`, `robot2.webp`, `ball.webp`, `ball2.webp` and `share.jpg` in `site/img/`.
Both appear in the pictures of this README, in `.github/readme/`. All rights to them are reserved. You
may show them unchanged to refer to this project, and keep them in a copy of this repository or the
npm package that you use or work on. If you publish your own version of the website, this README or
the tool, replace them.

The panel includes the fonts Host Grotesk and Inter, under the SIL Open Font License. Its text is in
`dist/studio/FONT-LICENSES.txt`.

Logos of other products, such as GitHub and Claude, belong to their owners.
