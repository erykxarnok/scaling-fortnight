# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| The `main` branch | Yes: security fixes land here first |
| The latest tagged release | Yes, once releases are published |
| Older releases | No: upgrade to the latest release |

## Reporting a vulnerability

**Do not open a public issue, pull request or discussion for a security problem.**

Report it privately with GitHub's private vulnerability reporting:

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Describe the problem and include the steps needed to reproduce it.

If that page is not available, contact a maintainer privately. The maintainers will publish a private contact route here before the first public release.

Include, where you can:

- the affected version or commit
- the input or configuration that triggers the problem
- what you expected, and what happened instead
- the potential impact, and any data or systems involved

Do not include personal data about real people in a report. Use placeholder names and reserved domains such as `example.com`.

## What to expect

These are the targets the maintainers aim for. They are not contractual.

- **Acknowledgement:** within 5 business days.
- **Triage:** a severity assessment and a plan within 10 business days.
- **Fix and disclosure:** a fix as soon as practical. Coordinated disclosure is normally within 90 days of the report, and sooner for actively exploited issues.
- **Credit:** reporters are credited in the advisory unless they ask not to be.

## Scope

**In scope**

- the code in this repository, including the crawler, the input handling, the scoring and the dataset output
- the Docker image built from this repository
- the security gate in `scripts/audit-prod.ts` and its exceptions in `security/audit-exceptions.json`
- anything that makes the Actor request URLs it was not asked to request, or that bypasses its robots.txt handling
- anything that makes the Actor connect to a loopback, private, link-local or other reserved address, or otherwise bypasses the private-network guard in `src/crawl/networkGuard.ts` (except name resolution done by a proxy the operator configured, which is documented)

**Out of scope**

- the websites that the Actor audits, and their configuration, hosting or vulnerabilities
- reports that the Actor requested a site that its operator chose to audit, with `respectRobotsTxt` set to `false`, when the README explains that behaviour
- denial of service through very large input lists, unless the input is outside the documented limits
- vulnerabilities in third-party dependencies that are already tracked in the audit exceptions file (see the audit gate in CI)

## Responsible use

This project is for auditing websites that you own or are allowed to audit. It must not be used to collect personal data for unsolicited contact in breach of applicable law. See the "Responsible use" section of the README.
