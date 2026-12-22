# Contributing

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run test:e2e   # uses installed Chrome; on CI, Playwright's Chromium
```

- A change to a billing or lifecycle rule needs an AWS page to support it, added to `docs/s3-billing-rules.md` with the date you read it, and a test whose expected value was not produced by the code.
- A price change needs its source and a new `asOf` date.
- Runtime dependencies are not accepted without a strong reason.
- Never attach a real inventory to an issue. `tierforecast generate` makes a synthetic one.
- `npm run screenshots` updates the pictures in the README.
