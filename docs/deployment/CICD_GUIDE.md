# CI/CD Pipeline Guide

This document explains the Continuous Integration and Deployment (CI/CD) pipelines for the Web3
Student Lab project. These pipelines ensure that all code contributions are verified for quality,
security, and correctness before being merged.

## Overview

We use **GitHub Actions** for our CI/CD workflows. The pipeline is triggered automatically on every
`push` to the main branch and for every `pull_request` targeting the main branch.

## CI Pipeline Flow

The CI pipeline is divided into three parallel jobs: **Backend**, **Frontend**, and **Contracts**.

### 1. Code Push / Pull Request

When a contributor pushes code or opens a PR, GitHub Actions initiates the workflow defined in
`.github/workflows/ci.yml`.

### 2. Build Verification

For each service (Backend, Frontend, and Contracts), the pipeline performs a build verification
step:

- **Backend**: Runs `npm run build` to ensure TypeScript compilation passes.
- **Frontend**: Runs `npm run build` (Next.js build) to verify the application can be bundled
  successfully.
- **Contracts**: Runs `cargo build` for Soroban smart contracts.

### 3. Automated Tests and Linting

The pipeline runs the following automated checks to maintain code quality:

#### Backend

- **Unit Tests**: Executes `npm test` using **Jest**. This verifies the core business logic, API
  endpoints, and utility functions.
- **Service Verification**: Ensures that the backend can connect to a mock database and that the API
  schema is consistent.

#### Frontend

- **Linting**: Runs `npm run lint` using **ESLint** to enforce consistent coding styles and catch
  common errors.
- **Static Analysis**: Next.js build verification includes a type-checking phase for TypeScript.

#### Contracts

- **Compilation**: Verifies that the Rust smart contracts compile successfully for the
  `wasm32-unknown-unknown` target.

#### Indexer

The `indexer` job in `.github/workflows/ci.yml` lints and tests the off-chain Soroban indexer:

- **Clippy**: `cargo clippy --workspace --all-targets -- -D warnings`
- **Tests**: `cargo test --workspace`

Both steps run with `working-directory: ./indexer`. The crate is a member of the root
`Cargo.toml` workspace, so Cargo resolves the workspace from the repo root and writes build
output to the root `target/` directory; `Swatinem/rust-cache` is pointed at `. -> target`
accordingly. Contract crates are a separate workspace under `contracts/` and are not built by
this job.

To reproduce locally:

```bash
cd indexer
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

### 4. SonarQube Quality Gate

`.github/workflows/sonarqube.yml` runs on pushes to `main`/`master` and on pull requests.

- `SONAR_TOKEN` and `SONAR_HOST_URL` are declared in the **job-level** `env:` block. GitHub
  evaluates a step's `if:` before that step's own `env:` is applied, so a token declared only at
  step level makes `if: env.SONAR_TOKEN != ''` always false and the scan is silently skipped.
- When the `SONAR_TOKEN` repository secret is set, the scan and the quality gate check both run.
  `SONAR_HOST_URL` defaults to `https://sonarcloud.io` if its secret is unset.
- When the secret is missing (for example on pull requests from forks, which do not receive
  secrets), the workflow emits a notice annotation and skips the analysis instead of failing.

## Deployment Pipeline (CD)

_Note: Deployment pipelines are currently under development._

The planned flow for CD is as follows:

- **Staging**: Merges to `main` trigger an automatic deployment to a staging environment (e.g.,
  Render or Vercel).
- **Production**: Tagged releases are deployed to the production environment after final manual
  verification.

---

_Last Updated: 2026-03-24_
