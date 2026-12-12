# SyncSkill Build Artifact Identity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan. Steps use checkbox syntax.

**Goal:** Record the exact final `dist` file set for clean and repeat builds.

**Architecture:** Build from an empty generated output directory and emit identity after runtime assets. Keep the Vitest stamp in the checkout's ignored `.cache`, outside the product artifact.

**Tech Stack:** npm, TypeScript, Node.js, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-12-build-artifact-identity-design.md`

## Global Constraints

Use an isolated checkout with no real installation or SSH targets. Keep build-info v1 and CLI introspection unchanged.

## Review Focus

Prove that stale JS and the old test stamp disappear, the copied assets are hashed, and the new test stamp changes no `dist` bytes.

### Task 1: Verify the final file set

- [ ] Add a clean then incrementally repeated `npm run build` test in a temporary checkout. Require the four copied asset paths, exact regular file count and recomputed digest. Seed obsolete JS and the former stamp before the second build and assert both are removed.
- [ ] Run the test against the old build order and read its failing assertion.
- [ ] Move digest generation after all copied files and start from empty generated output.
- [ ] Move `BUILD_STAMP` to the per-checkout `.cache` directory and create its parent. Test that writing it changes no artifact entries and that a modified build-info writer invalidates the stamp.
- [ ] Run targeted tests, then `npm test` with isolated HOME on Node 24. Review the patch, commit, fast-forward and verify the merged revision in isolation.
