## What this changes

<!-- A short summary of the change, and why it is needed. -->

## Type of change

- [ ] Bug fix (no behaviour change for correct use)
- [ ] New or changed detection signal, platform or provider
- [ ] Scoring change (state which business modes are affected)
- [ ] Crawling, robots.txt or User-Agent behaviour
- [ ] Input or dataset schema change
- [ ] Documentation, tests or tooling only

## Checklist

- [ ] `npm run check` passes locally (typecheck, build, tests, offline dry run)
- [ ] New detection signals have a positive and a negative test with a real HTML fixture
- [ ] No personal data (emails, phone numbers, names) in fixtures, snapshots or logs; fixtures use reserved names
- [ ] Any change to robots.txt, redirects or request gating has tests that prove the request is not made when it must not be
- [ ] A changed dataset column is reflected in `.actor/dataset_schema.json` and the Console views
- [ ] Any new runtime dependency is licensed under MIT, BSD, ISC or Apache-2.0, and its reason is stated below
- [ ] User-visible behaviour changes are described in the README or the release notes

## Dependencies

<!-- New or upgraded runtime dependencies: name, version, licence, and why it is needed. "None" if not applicable. -->

## Notes for reviewers

<!-- Anything you would like a reviewer to look at first. -->
