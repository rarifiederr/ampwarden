# Contributing

## License

Ampwarden is licensed under AGPL-3.0-only (see `LICENSE` and
`docs/adr/0001-license.md`). By contributing you agree your contribution is
licensed the same way.

## Code provenance

- Porting or adapting code from [Vaultwarden](https://github.com/dani-garcia/vaultwarden)
  (also AGPL-3.0-only) is allowed. Add a comment naming the Vaultwarden file the
  logic came from.
- Bitwarden server and clients sources may be read for request and response
  shapes. Code copied from the Bitwarden server must come only from its
  AGPL-3.0 parts, never from the parts under the Bitwarden License.
- Third-party data and builds (the web vault, equivalent-domains data) are
  shipped as separate, unmodified artifacts under their own licenses.

## Dependencies

Packages the Lambdas import at runtime go in `dependencies`; build, test and
deploy tooling goes in `devDependencies`. CI audits `dependencies` with
`npm audit --omit=dev --audit-level=high`, so a runtime package left in
`devDependencies` escapes that check.

## Security

Never log request or response bodies; they contain key material and encrypted
vault data. Report security problems privately to the maintainer, not in public
issues.
