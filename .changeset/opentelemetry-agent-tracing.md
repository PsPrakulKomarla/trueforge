---
'@truefoundry/trueforge-core': patch
---

Add `OpenTelemetryAgentTracing`, an `AgentTracing` implementation backed by `@opentelemetry/api`, exporting agent, sub-agent, local tool, and remote MCP spans with status, error category, and `AgentThreadMetrics` attributes — no prompt, tool payload, or error text recorded unless `recordErrorDetails` is enabled. Also exports the named `AgentLocalToolSpanInput` / `AgentRemoteMcpToolSpanInput` span-input types.
