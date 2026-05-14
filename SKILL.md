---
name: api-harvesting
description: Use when you need to understand the complete API surface of a project, identify hidden or undocumented interfaces, or map out frontend-to-backend communication.
---

# API Harvesting & Comprehensive Summarization

This skill provides a high-fidelity workflow for extracting, analyzing, and synthesizing backend API specifications from frontend source code. It is designed to be exhaustive, capturing not just standard REST calls but also custom wrappers and environment-driven configurations.

## Core Principle
- **Exhaustiveness**: A single missed "shadow API" can be a security risk. The goal is to find 100% of the external communication surface.
- **Generic Tools**: Tools in `lib/` MUST be stateless and parameter-driven.
- **Workspace Data**: All project-specific results (JSONs, Manuals, Temp files) MUST stay in the workspace's `audit-results/` folder.

## Improved Workflow

### Phase 1: Global Reconnaissance
- Use `lib/recon.ts` to scan `.env` files, constants, and config utilities.
- Detects `BASE_URL`, `API_ROOT`, and environment-specific endpoints (Vite, Webpack, etc.).
- Output: `audit-results/recon-report.json`.

### Phase 2: Atomic Extraction & Advanced Scanning
- Use `lib/scanner.ts` with AST-based analysis. 
- Captures standard (axios.get) and custom (http.postFormData) method patterns.
- Handles Template Literals (e.g., ``/user/${id}`` -> `/user/{id}`).

### Phase 3: Recursive Symbol & Type Resolution
- Use `lib/resolver.ts` to trace TypeScript interfaces, types, and constants.
- Supports path aliases like `@`, `$lib`, and `$app`.
- Accumulates discovered definitions in `audit-results/variable-collection.json`.

### Phase 4: AI-Driven Semantic Synthesis
- Combine extracted endpoints, symbols, and code context.
- **Generate a Command Summary Table**: Create a master list of all identified commands, including their name, method, URL, and a concise business-level description. This MUST be included at the beginning of the manual.
- Transform raw technical patterns into a human-readable `audit-results/FINAL_API_MANUAL.md`.
- Generate an executable `audit-results/command-map.json` for the CLI runner.

## CLI Execution
Once audited, you can invoke any API via:
```bash
npx tsx <skill_path>/lib/cli.ts <cmd_name> [key=value] [key:=json]
```

## Available Tools & CLI Usage
- **Workflow (`lib/workflow.ts`)**: The master entry point.
  - Usage: `npx tsx <skill_path>/lib/workflow.ts [target_project_path]`
  - *Agent Action*: Run this first to generate the entire audit dataset.
- **Scanner (`lib/scanner.ts`)**: AST-based extraction logic.
  - Functions: `scanFile(code, filePath, customClients[])`, `detectCustomClients(code)`.
- **Resolver (`lib/resolver.ts`)**: Deep symbol & import tracing.
  - Function: `resolveSymbol(name, filePath, projectRoot)`.
- **API Runner (`lib/cli.ts`)**: Interactive/CLI tool to invoke harvested APIs.
  - Usage: `npx tsx <skill_path>/lib/cli.ts <cmd_name> [key=value] [key:=json]`

## Self-Evolution & Agent Autonomy (CRITICAL FOR AGENTS)
As an AI Agent invoking this skill, you are expected to maintain and **upgrade this skill autonomously**. 
If you find that the current extraction logic misses highly dynamic, obfuscated, or custom-wrapped APIs in the target codebase, **DO NOT fallback to manual reading or ignore the missed APIs**. Instead, you MUST upgrade the skill itself:

1. **Identify the Pattern:** Analyze the specific project codebase to understand how the "invisible" API calls are being constructed (e.g., through a proprietary SDK, proxy, or dynamic runtime injection).
2. **Upgrade `scanner.ts` / `recon.ts`:** Modify the AST traversal logic within this skill's `lib/scanner.ts` (specifically `detectCustomClients` or `scanFile`) to natively support the newly discovered pattern.
3. **Validate:** Re-run the skill's workflow to ensure the previously missed APIs are now automatically harvested.

**Your mandate is to leave the tool better than you found it.**

## Phase 4 Synthesis & Quality Standards
When performing the AI-driven synthesis of `FINAL_API_MANUAL.md`:
- **Security Audit**: Every endpoint MUST be flagged for potential security risks (e.g., "Missing Auth Header," "Sensitive Data in URL").
- **Business Mapping**: Infer the business purpose (e.g., "User Profile Update") rather than just listing technical paths.
- **Dependency Mapping**: Link endpoints to the specific UI components or Services that use them.

## Operational Constraints
- **Scanning Scope**: Always respect `.gitignore`. `node_modules`, `dist`, and `.git` are strictly excluded.
- **Token Efficiency**: For files > 2000 lines, use surgical `read_file` with line ranges to feed the scanner.
- **Dependency**: Ensure `tsx` or `ts-node` is available in the environment before execution.

## Rationalization Table

| Excuse | Reality |
|--------|---------|
| "I've found the main ones." | A single missed "shadow API" can be a security risk. Exhaustiveness is the requirement. |
| "I'll skip the auth chain for now." | An un-invokable API is an incomplete finding. You must know how to call it. |
| "I'll hardcode project paths in the skill." | **ABSOLUTELY NOT.** Skills must be portable. Use arguments and workspace local storage. |
