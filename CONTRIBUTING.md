# Contributing

Thank you for considering a contribution. This project is an Apify Actor that audits business websites over plain HTTP. Contributions are welcome in the form of bug reports, detection fixes, new fingerprints, documentation and tests.

By contributing, you agree that your contribution is licensed under the [Apache License, Version 2.0](LICENSE), the same licence as the project (Section 5 of the licence). No separate contributor agreement is required.

Please also read the [Code of Conduct](CODE_OF_CONDUCT.md) and the [Security Policy](SECURITY.md). Report security problems privately, never as a public issue.

## Project principles

These are deliberate design constraints, not preferences. Please keep them in mind when you propose a change.

- **HTTP only.** The Actor does not run a headless browser. The crawler uses `CheerioCrawler`, and a change that adds Playwright, Puppeteer or any other browser needs a maintainer decision first.
- **Observable evidence only.** Every finding must be backed by something a visitor could observe: a URL, a missing element, a header or an HTTP status. The Actor never guesses at intent.
- **Respect for websites.** Every request is checked against robots.txt by default, and the crawler identifies itself with a User-Agent. A change must not weaken either, and any change to request gating needs tests that prove a forbidden request is never made.
- **Modest resources.** The Actor must run in 512 MB to 1 GB of memory. Keep parsing and buffering bounded.
- **No personal data in the repository.** Fixtures, snapshots and examples use reserved names (`example.com`, `example.org`) and placeholder people.

## Getting set up

You need Node.js 22 or later.

```bash
npm ci                 # install exact dependencies from the lockfile
npm run check          # typecheck, build, all tests and the offline dry run
npm run audit:prod     # the production dependency audit gate
```

`npm run dry-run` runs the compiled Actor against local mock websites, so it needs no internet access.

## Making a change

1. Open an issue first for anything larger than a small fix, so the approach can be agreed.
2. Create a branch from `main`. Do not commit to `main` directly.
3. Make the change with tests. Run `npm run check` until it passes.
4. Open a pull request and fill in the template. Keep one logical change per pull request.

### Adding or changing a detection signal

A detector is a fingerprint in `src/analyzers/signatures.ts` or a check in `src/analyzers/detectors.ts`. For each new signal:

- Add a **positive** test: a minimal HTML fixture under `tests/fixtures/` that really contains the signal. Use a snippet of markup, not a full copy of someone else's page.
- Add a **negative** test: a fixture that mentions the same brand or word in plain text but does not use it. The detector must not fire on body copy.
- Keep the match anchored to markup, a resource URL or a header, as the existing signatures are.
- Explain the signal in the README's detection table if it is user-visible.

### Changing crawling, robots.txt or the User-Agent

These changes need a maintainer review (see `CODEOWNERS`). Each one needs a test that shows the behaviour on a real local HTTP server, for example a disallowed URL that is never requested. Do not add a flag that disables robots.txt by default, and do not hide the robots status from the output.

### Adding a new way to make requests

Every outbound request must go through the private-network guard (`src/crawl/networkGuard.ts`): call `assertTarget(url)` before each request and each redirect hop, and use `guardedClientOptions(guard)` when no proxy is used. Add a test on real sockets that shows a private target gets zero connections, with a control that shows the same request connects when the guard is off.

### Changing the dataset or the input schema

If you add or rename a column, update `.actor/dataset_schema.json`, the Console views that reference it, and the README output table. The dataset schema test fails when they disagree.

### Adding a dependency

- Runtime dependencies must be licensed under MIT, BSD, ISC or Apache-2.0. Copyleft licences such as GPL or AGPL are not accepted for runtime code.
- Explain in the pull request why the dependency is needed and why the existing ones are not enough.
- A dependency that adds a high or critical advisory to the production tree fails the audit gate. It needs an accepted, time-limited exception with a documented reason, and a maintainer must approve that.

## Commit messages and pull requests

- Use the imperative mood in the subject line, for example "Reject private IPv4 targets".
- Explain the reason for the change in the body, not only what changed.
- Keep the subject under about 72 characters.

## Working with AI assistance

AI-assisted contributions are welcome. If a change was substantially produced with an AI tool, say so in the pull request. You are responsible for understanding every line you submit, and for being able to explain it and test it. A reviewer may ask you to walk through the logic, so do not submit code you have not read.

Do not paste secrets, personal data or private website content into any tool.

## Questions

Use the GitHub Discussions tab for questions, and the issue templates for bugs, detection problems and feature requests.
