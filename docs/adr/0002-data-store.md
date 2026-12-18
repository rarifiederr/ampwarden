# 2. Data store: DynamoDB

Date: 2026-12-18 · Status: accepted · Issue: #3

## Context

The server stores per-user key material, encrypted vault items, organizations
and their permissions. A household deployment has a few users and a few
thousand items, so idle cost and operations matter more than query flexibility.

## Options

- DynamoDB, one table, on-demand capacity.
- Aurora Serverless v2 PostgreSQL (can pause to zero). Mirrors Vaultwarden's
  relational schema and makes organization permissions plain SQL, but needs
  VPC networking or the Data API, resumes from pause in seconds, and costs more
  while active.

## Decision

DynamoDB, single table, on-demand capacity, point-in-time recovery on,
encrypted with a customer managed KMS key, TTL for short-lived records.

## Consequences

- No VPC for Lambdas; near-zero cost at rest.
- Keys and GSIs are derived from a written access-pattern list (#8,
  `docs/data-model.md`) before handlers are built.
- Organization permission checks are computed in code from membership,
  collection and group records; the rules get a dedicated test suite (#36).
- Multi-item atomic writes are limited to 100 items per transaction, which
  shapes key rotation (#24) and imports (#32).
- Repository tests use DynamoDB Local.
