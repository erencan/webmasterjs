# Contributing

## Tests

```sh
npm install
npm run typecheck
npx playwright install chromium   # once
npm test
```

## Demo shop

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

## The free CDN and the website

Both are in this repository. [service/README.md](service/README.md) explains how they are deployed.
