# Security Policy

Howard (Open Ultron) can hear you, see your screen, and automate actions on your Mac, so security reports are very welcome.

## Reporting a Vulnerability

**Please do not open a public issue, pull request, or discussion for a security problem.**

Report it privately via the [Security tab](https://github.com/NielHitesh001/Howard/security) and choose **Report a vulnerability**. Only the maintainers can see the report.

Please include:

- what an attacker can do and what preconditions they need (same machine, same network, a visited web page, or untrusted text Ultron reads);
- steps to reproduce or a minimal proof of concept;
- the commit hash and your macOS version (e.g., macOS 15.x Apple Silicon / Intel);
- a suggested fix, if you have one.

Remove API keys, tokens, and personal data from logs and screenshots before attaching them.

## What Happens Next

This is an open-source project maintained by Niel Hitesh, so there is no guaranteed SLA. Reports will be triaged privately where possible and disclosed once a fix is available. Please keep details private until then.

## Supported Versions

Fixes land on `main` (macOS-only). Older releases and historical non-macOS builds are not patched separately.

## In Scope

- The local FastAPI server (`127.0.0.1:8000`) and HUD (`127.0.0.1:5173`), including CSRF/Origin/DNS-rebinding protections.
- Actions executed without required confirmation gates, including via prompt injection in web, email, or file content.
- Sandbox escapes from allowed read-write directories or write attempts into read-only indexed project roots.
- API keys, voice data, screen/camera frames, or local memory leaking off-device unexpectedly.
- Native macOS Tauri app (`frontend/src-tauri/`) and installer/lifecycle scripts.

## Out of Scope

- Attacks requiring an attacker who already controls your macOS user account or unlocked session.
- Vulnerabilities in third-party AI providers or external services themselves.
- Automated scanner output without a demonstrated exploit path.

## Testing Safely

Test only on your own devices, accounts, and keys, or targets for which you have explicit written authorization.

For a full breakdown of what data can leave your Mac, see [Privacy & Data Flows](README.md#privacy--data-flows) and [SECURITY-ASSESSMENT.md](SECURITY-ASSESSMENT.md).
