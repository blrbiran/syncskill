# Absolute Git Source Diagnostics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** Identify an old absolute Git source path and show how to adapt it safely.

**Architecture:** Carry a typed diagnostic from the source scanner to doctor in the same discovery pass, with no change to link and pull decisions.

**Tech Stack:** TypeScript, Node.js, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-12-absolute-git-source-diagnostics-design.md`

## Global Constraints

Use temporary HOME, checkout and remote fixtures. Preserve unreadable source repair guards and observed checkout aliases. Keep the raw configured path unchanged.

## Review Focus

Check an absolute path with a missing or aliased checkout, a valid relative path with a missing checkout, line breaks in configured values, and the legacy local source type.

### Task 1: Diagnose a rejected path

- [ ] Add failing cases in `config-doctor.test.ts` and relevant CLI/sync fixtures. A source with an absolute Git path must give one named, actionable warning, survive repair and remain unverifiable. Correct it in the fixture and verify the same skill is visible.
- [ ] Add the typed cause to `scanSourceSkillEntries` and carry it through existing discovery results. Use a non-repairable diagnostic code in `diagnoseConfig` and single-line quoting for author-controlled values.
- [ ] Run focused checks, existing alias protection cases and `npm test` on Node 24 in isolation. Review, commit and integrate only after the gate.
