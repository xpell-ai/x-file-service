# Changelog

## [2.1.0] — Unreleased candidate

Starts the coordinated File Service version line at 2.1.0 and carries forward the reviewed bounded camera and media contract. Consumers using 0.1.0 or ^0.1 require an explicit upgrade to consume this release.

## [0.1.0] — 2026-11-13 (unreleased supporting candidate)

- Prepare the existing canonical file-reference DTOs, server storage service and browser upload client as a supporting dependency of Xpell 2.0.8 Node/UI.
- Retain the independent 0.1.0 version and source workspace links; this package is not relabeled 2.0.8.
- Include the declared MIT license and this changelog; correct repository metadata to the actual source origin.

Existing package tests cover the current file-service contracts. Gate 3 must verify the packed server/client/shared entrypoints and clean installation with Core 2.0.8. Public unauthenticated npm currently returns 404; ownership and version availability must be authenticated before any publication.
