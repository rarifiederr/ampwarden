# 1. License: AGPL-3.0

Date: 2026-12-18 · Status: accepted · Issue: #2

## Context

Ampwarden reimplements the Bitwarden client API. The two main references are
Vaultwarden (AGPL-3.0) and the Bitwarden server, whose core is AGPL-3.0. The
web vault we will serve is built from Bitwarden's GPL-3.0 clients.

## Options

- AGPL-3.0: same as the ecosystem; lets us read and port Vaultwarden logic.
- GPL-3.0: similar, but no network-use clause for a hosted service.
- MIT or Apache-2.0: only workable with a strict clean-room process.

## Decision

Ampwarden is licensed under the GNU Affero General Public License, version 3
only (SPDX `AGPL-3.0-only`), the same terms Vaultwarden uses, so its code can
be ported or adapted with attribution. The full text is in `LICENSE`.

## Consequences

- Anyone running a modified Ampwarden for others must offer its source.
- Ported code keeps a comment naming the Vaultwarden file it came from.
- Third-party assets keep their own licenses: the web vault (GPL-3.0) and the
  equivalent-domains data are shipped as separate, unmodified artifacts.
- "Bitwarden" is used only descriptively ("Bitwarden-compatible"), never in the
  product name or logo.
