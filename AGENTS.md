# MAX Video Downloader – CoApp

## Scope and Ownership

- CoApp is the native messaging host for MAX Video Downloader, not a standalone media downloading application.
- CoApp owns native FFmpeg execution, direct HTTP transfers, process lifecycle, filesystem operations, native messaging, platform-specific helpers, installation, packaging, and distribution.
- The extension owns media detection, stream interpretation, FFmpeg command construction, download scheduling, user intent, and UI state.
- Do not duplicate extension-owned business logic inside CoApp or introduce independent media-processing policies.
- Supplied FFmpeg binaries in `bin/` are CoApp's authoritative packaging inputs. CoApp validates and packages those binaries without depending on the FFmpeg builder repository. FFmpeg source changes, compilation, and synchronization are owned outside CoApp.
- Preserve the repository's ability to operate independently. Use the parent workspace for extension integration when available, not as a prerequisite for CoApp's own build and test workflows.

## Workflow Documentation

- Use [README.md](README.md#development) as the primary reference for environment setup, repository structure, build inputs, toolchains, supported targets, testing, verification, and release commands.
- Verify documented commands and assumptions against the current implementation before relying on them.
- Update affected documentation in the same change when commands, prerequisites, compatibility requirements, ownership boundaries, or operational behavior change.
- Keep README.md useful to both application users and anyone working with the source code. Keep installation instructions accessible and development documentation concise.
- AGENTS.md defines engineering constraints and decision-making rules. Do not duplicate operational documentation or maintain a separate inventory of commands here.
- Do not expose credentials, private infrastructure details, machine-specific workspace paths, or sensitive investigation data in committed documentation, fixtures, or test artifacts.

## Engineering Contract

- Diagnose the root cause before editing. Trace ownership, execution flow, and resource lifetimes against the current implementation.
- Prefer minimal, centralized changes over duplicated logic, speculative abstractions, compatibility shims, and unnecessary fallbacks.
- Maintain one current media execution contract. Verify extension consumers before changing message fields, response semantics, or lifecycle guarantees. Coordinate breaking changes through the extension's minimum CoApp version. The existing update UX rejects outdated native execution, and automatic engine selection can use WASM where applicable. Avoid obsolete media contracts, protocol negotiation, and compatibility branches.
- Keep filesystem ownership, process termination, cancellation, resource cleanup, and completion reporting consistent across execution paths.
- CoApp prevents destination conflicts between its own active jobs and respects explicit overwrite authorization. It does not guarantee filesystem ownership against external processes or user actions. Ordinary external filesystem races are accepted.
- Distinguish requested cancellation, successful completion, execution failure, timeout, and external termination. Do not infer user intent from ambiguous runtime signals.
- Keep detailed persistent local diagnostics, including complete native requests, effective FFmpeg executable and arguments, URLs, headers, manifest staging, filesystem operations, errors, and native results. Bound repetitive progress and embedded binary previews, and keep log rotation enabled.
- Keep local logs private to the user account. Local logs retain diagnostic values and are separate from externally transmitted diagnostics. External reports must use their own payload policy and must not automatically upload the local log.
- Preserve unrelated behavior. Do not refactor code solely for stylistic consistency or theoretical improvements without a concrete benefit.

## Platform and Packaging Compatibility

- Preserve supported Windows, macOS, and Linux architectures and their respective compatibility baselines. Use `scripts/targets.json` and the owning build configuration as the source of truth.
- Modern packages use Node 18, while legacy `mac10-x64` and `win7-x64` packages use Node 12. Verify runtime API availability independently of syntax transpilation.
- Preserve platform-specific compiler, linker, packaging, and deployment constraints unless there is a verified reason to change them.
- Keep `build-coapp.sh` as the central build, distribution, verification, and release entry point. Extend the existing workflow rather than introducing parallel build or verification mechanisms.
- Let the build manage native helper cache invalidation. When changing helper inputs, verify regeneration, cache reuse, and packaged contents for the affected targets as appropriate.
- Preserve shared helper compatibility with the oldest supported consumer of each cached binary.
- Keep build-input and release verification focused on relevant inputs and demonstrated compatibility requirements. Unrelated operational changes must not unnecessarily invalidate completed builds.
- Preserve explicitly documented compatibility exceptions. Do not silently relax other checks or treat known compatibility warnings as successful compatibility validation.
- Verify platform-specific behavior against official documentation, current implementation, and actual runtime behavior where practical.

## Continuous Engineering Improvement

Treat development, debugging, testing, build, verification, and operational workflows as part of the engineering system. Reduce recurring work for maintainers and future agents whenever actual work reveals a worthwhile opportunity.

- Before reconstructing a command, procedure, fixture, or harness, check whether the repository already provides an equivalent capability.
- Recognize recurring manual steps, expensive investigations, reusable verification methods, and non-obvious technical findings that would otherwise need to be rediscovered.
- Preserve valuable workflows through existing package scripts, test infrastructure, build entry points, or repository-owned development utilities. Prefer simplifying or extending existing mechanisms over introducing parallel ones.
- Promote temporary scripts, fixtures, and harnesses into maintained tooling when they address a demonstrated recurring, expensive, or operationally important need. Preserve reproducible regression coverage rather than disposable investigation artifacts.
- Prefer executable, repeatable workflows over manual procedures. When automation is impractical or disproportionate, document verified procedures, prerequisites, constraints, and important findings near their owning workflow.
- Make maintained capabilities discoverable through conventional entry points and concise documentation. Update relevant guides when workflows change; remove superseded mechanisms and instructions.
- Preserve repository ownership boundaries, existing compatibility requirements, and validation guarantees. Do not introduce cross-repository dependencies merely for convenience.
- Keep expensive, platform-specific, destructive, or externally acting workflows explicitly invoked unless they are already part of an authorized build or operational process.
- Assess improvements by expected future effort saved, reliability, complexity, and maintenance cost. Do not preserve trivial commands, transient debugging scripts, redundant tests, speculative abstractions, or incidental findings without lasting engineering value.
- Make small, justified workflow improvements opportunistically within the current task. Report substantial or unrelated infrastructure opportunities for approval rather than expanding scope independently.
- Include implemented workflow improvements in the final change summary and commit message.

Before finishing a substantial task, consider whether any valuable work performed during the task will otherwise have to be reconstructed in a future session. Preserve it when justified; do not manufacture improvements when none are needed.

## Validation and Reporting

- Run the narrowest validation that matches the affected functionality. Validate the consuming extension integration whenever a change crosses the native messaging boundary.
- Prefer targeted regression tests for behavioral defects. Use `npm test` for CoApp's fast tests and the parent workspace's lint command when working from that checkout.
- Keep ordinary source-level testing independent of FFmpeg binaries, Docker, native compilers, and installer tooling.
- Reuse the existing native host fixtures and verification infrastructure for source-level and packaged testing.
- Use real FFmpeg execution when validating media output, cancellation, process termination, or media-related filesystem behavior. Stand-in processes are useful for deterministic lifecycle tests but do not establish real-media compatibility.
- When changing platform-specific helpers or packaging, validate the affected build targets and packaged executables where practical.
- Prefer targeted builds and tests over rebuilding every distribution. Run full distribution builds when required by the task or release workflow.
- Distinguish static binary inspection, native execution, container or VM execution, emulation, and unavailable runtime validation. Successful execution on a modern system does not establish compatibility with an older supported baseline.
- If a command was interrupted or canceled, assume the user stopped it intentionally; inspect for partial side effects before retrying.
- Report the root cause, files changed, behavior before and after, validation performed, and remaining risks. Explicitly disclose changes beyond the requested scope and distinguish verified behavior from assumptions.

## Release Operations

- Artifact inspection must remain independently usable without requiring an existing release record.
- Publication requires the complete verified release set, matching build inputs, and valid artifact checksums. Do not bypass established publication checks to release stale or incomplete artifacts.
- Preserve the ability to replace existing release assets when explicitly publishing the same version.
- Do not publish releases, replace remote assets, create or push tags, or initiate external scanning without explicit authorization or as part of an explicitly authorized release workflow.
- Follow the existing [release workflow](README.md#release-workflow). Do not introduce separate publication or artifact-management mechanisms.

## Versioning and Commit Messages

- When meaningful CoApp changes are made, bump the patch version (the last number) in `package.json` by the count of independent meaningful changes. Do not count micro-changes, individual files, or implementation steps separately.
- Keep package metadata and any tracked lockfile version metadata consistent with `package.json`.
- Count related fixes, implementation changes, tests, and documentation updates as one change when they serve the same underlying purpose.
- Do not bump the extension's `manifest.json` version for CoApp-only changes. Each repository owns its version and release lifecycle.
- Never create git commits automatically.
- When changes were made, provide a copy-ready commit message in a code block for manual use. Use one or more Conventional Commits-style sections (`feat:`, `fix:`, `refactor:`, `perf:`, `build:`, `test:`, `style:`, `chore:`, `docs:`, etc.), each consisting of a descriptive subject followed by a bullet list of related meaningful changes.
- Use multiple sections within a single commit message when changes have distinct purposes or belong to different categories. Do not force unrelated changes under a single subject or category. Consolidate related changes under the same section and avoid redundant categorization.
- When bumping the patch version, the total bullet count across all sections must match the increment. Section subjects do not count as independent changes.
- Commit messages are the authoritative source for downstream release notes. Preserve what changed, why, resulting behavior, and relevant technical decisions, conditions, and limitations.
- Cover all meaningful changes actually made, including internal improvements and changes beyond the original request. Group related changes within a bullet without losing their distinct substance; use separate bullets for independent changes. Do not pre-filter for public changelog eligibility.
- When integrating updated FFmpeg binaries or other artifacts from another repository, describe the actual behavioral improvements, fixes, and compatibility implications they bring to CoApp and MAX Video Downloader, not merely which artifacts were updated.
- Do not invent capabilities, compatibility guarantees, or validation results.
