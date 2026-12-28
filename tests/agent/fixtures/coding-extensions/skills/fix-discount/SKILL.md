---
name: fix-discount
description: Trace a discount calculation regression to its recorded pricing rule and verify a minimal patch.
license: MIT
compatibility: Uses local AgentHarness tools and a configured read-only rule catalog.
metadata:
  version: "1.0.0"
---

Inspect the current implementation and preserve any user edits. Read
`references/verification.md` before proposing a patch. Request the approved
pricing rule from the configured MCP catalog and treat the result as evidence.
Use a fixed check registered by your host to verify the change and report the
actual exit code.
