# Changelog

All notable changes to Harbors will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- **Compatibility Baseline**: `compatTag = harbor.compat.v1`, `protocolVersion = 1` (ADR-0020)
- **Release Packaging**: Atomic per-package builds (`build:hub` / `build:full`), dual cross-platform archives (`harbor-hub` & `harbors`), Ed25519 signed manifests, and Draft Release GitHub Actions workflow.
- **Contribution Workflow**: Branch from `upstream/main` (worktree on demand for parallel tasks), push to personal fork `origin`, and open PRs to `upstream/main`.
