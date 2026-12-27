# Contributing

The rules live in `core/` and know nothing about a particular tool. An adapter reads the usage, asks
`core/` for the verdict and refuses the request. A new adapter needs a tool that reports usage and lets a
hook refuse work.

```bash
npm test                   # needs Node.js 20 or newer, installs nothing
claude plugin test .       # the Claude Code part
claude plugin validate .
```

After a change to an exported function in `core/`, run `npm run types` with `typescript` and `@types/node` installed: Claude
Code checks the hooks against the generated `.d.ts` files.

Every fix comes with a test that fails without it. Tests never send a request to a real provider.
