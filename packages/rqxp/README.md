# rqxp

Thin alias for @rooqx-pay/cli, not a second implementation. The binary awaits the scoped CLI, rejects mismatched package metadata, and propagates its status. The public runCli export is the scoped package's export. Use exact aligned packages and local-only resolution in development. See the scoped CLI README for commands and limitations. Task 039 candidate only, not published.


The alias checks its own identity and the scoped CLI version before loading it. The scoped CLI checks both installed ESM and CJS operations exports, including their declarations, before launching a database or installed-operation command. Exact version alignment is necessary; it is not evidence that a mixed registry rollout is qualified. Both bins and the alias must be exercised against the actual aligned tarball set in fresh consumers. Missing installed authority remains unavailable; no alias supplies it.

Installed commands use the same authenticated local mTLS client as the scoped CLI. No alias name, socket path or environment variable is an authority grant. See the scoped CLI README for host provisioning and recovery. Missing host, certificate or scoped permission remains unavailable or denied; no direct payment database fallback. migrate --apply remains the dedicated owner operation.
