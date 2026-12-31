import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { AgentThreadMetrics } from '../../../src/core/runtime/metrics';
import { NOOP_AGENT_TRACING } from '../../../src/core/tracing/NoopAgentTracing';
import { OpenTelemetryAgentTracing } from '../../../src/core/tracing/OpenTelemetryAgentTracing';
import { installFakeTracer, spanAt, spanNamed, type FakeTracer } from './otelTestHelpers';

const SECRET_PROMPT = 'PROMPT_SECRET_a1b2c3d4';
const SECRET_TOOL_INPUT = 'TOOL_INPUT_SECRET_e5f6g7h8';
const SECRET_TOOL_OUTPUT = 'TOOL_OUTPUT_SECRET_i9j0k1l2';
const SECRET_ERROR = 'ERROR_SECRET_m3n4o5p6';
const SECRET_HOST = 'SECRET_HOST_INTERNAL_q7r8s9t0';

// This file asserts behaviour with the API's default no-op context manager: spans must
// still nest correctly through the adapter's own execution tracking.
beforeAll(() => {
  context.disable();
});

const installed = installFakeTracer();
const tracer: FakeTracer = installed.tracer;
let tracing: OpenTelemetryAgentTracing = new OpenTelemetryAgentTracing();

beforeEach(() => {
  tracer.reset();
  tracing = new OpenTelemetryAgentTracing();
});

afterAll(() => {
  installed.restore();
});

function snapshot(span: { attributes: Record<string, unknown>; events: unknown; status: unknown }): string {
  return JSON.stringify({ attributes: span.attributes, events: span.events, status: span.status });
}

describe('OpenTelemetryAgentTracing', () => {
  it('wraps init in a span and records success', async () => {
    const result = await tracing.withInitSpan(async () => 'ready');

    expect(result).toBe('ready');
    const span = spanNamed(tracer, 'trueforge.init');
    expect(span.ended).toBe(true);
    expect(span.status.code).toBe(SpanStatusCode.OK);
    expect(span.parent).toBeUndefined();
  });

  it('records init failures with the error category and rethrows', async () => {
    const failure = new Error(`init failed: ${SECRET_ERROR}`);

    await expect(
      tracing.withInitSpan(async () => {
        throw failure;
      }),
    ).rejects.toThrow('init failed');

    const span = spanNamed(tracer, 'trueforge.init');
    expect(span.ended).toBe(true);
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: 'Error' });
    expect(span.events).toEqual([{ name: 'exception', attributes: { 'exception.type': 'Error' } }]);
    expect(snapshot(span)).not.toContain(SECRET_ERROR);
  });

  it('starts a root agent span without recording the prompt payload', () => {
    const root = tracing.startRootSpan(JSON.stringify({ prompt: SECRET_PROMPT }));

    const span = spanNamed(tracer, 'trueforge.agent.run');
    expect(span.parent).toBeUndefined();
    expect(span.ended).toBe(false);
    expect(span.attributes).toEqual({});

    root.end();
    root.end();
    expect(span.ended).toBe(true);
    expect(tracer.spans).toHaveLength(1);
    expect(snapshot(span)).not.toContain(SECRET_PROMPT);
  });

  it('nests sub-agent spans under their parent trace', () => {
    const root = tracing.startRootSpan('root input');
    const subAgent = root.startSubAgent('worker', JSON.stringify({ instructions: SECRET_PROMPT }));

    const rootSpan = spanNamed(tracer, 'trueforge.agent.run');
    const subSpan = spanNamed(tracer, 'trueforge.subagent.run');
    expect(subSpan.parent).toBe(rootSpan);
    expect(subSpan.attributes['trueforge.subagent.name']).toBe('worker');
    expect(snapshot(subSpan)).not.toContain(SECRET_PROMPT);

    subAgent.end();
    root.end();
    expect(subSpan.ended).toBe(true);
    expect(rootSpan.ended).toBe(true);
  });

  it('marks the agent span successful', () => {
    const root = tracing.startRootSpan('input');
    root.setSuccess();

    expect(spanNamed(tracer, 'trueforge.agent.run').status.code).toBe(SpanStatusCode.OK);
    root.end();
  });

  it('records errors as an error status with the category only', () => {
    const root = tracing.startRootSpan('input');
    root.setError(new TypeError(SECRET_ERROR));

    const span = spanNamed(tracer, 'trueforge.agent.run');
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: 'TypeError' });
    expect(span.events).toEqual([{ name: 'exception', attributes: { 'exception.type': 'TypeError' } }]);
    expect(snapshot(span)).not.toContain(SECRET_ERROR);
    root.end();
  });

  it('categorises non-Error throws without leaking their text', () => {
    const root = tracing.startRootSpan('input');
    root.setError(`plain failure: ${SECRET_ERROR}`);

    const span = spanNamed(tracer, 'trueforge.agent.run');
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: 'string' });
    expect(snapshot(span)).not.toContain(SECRET_ERROR);
    root.end();
  });

  it('records full exceptions when recordErrorDetails is enabled', async () => {
    const detailed = new OpenTelemetryAgentTracing({ recordErrorDetails: true });
    const failure = new Error(`could not reach ${SECRET_HOST}`);

    await expect(
      detailed.withInitSpan(async () => {
        throw failure;
      }),
    ).rejects.toThrow();

    const span = spanNamed(tracer, 'trueforge.init');
    expect(span.status.message).toContain(SECRET_HOST);
    const exceptionEvent = span.events.find(event => event.name === 'exception');
    expect(exceptionEvent?.attributes?.['exception.message']).toContain(SECRET_HOST);
  });

  it('passes the configured tracer name to the OpenTelemetry API', () => {
    const customTracing = new OpenTelemetryAgentTracing({ tracerName: 'my-app' });

    expect(customTracing).toBeDefined();
    expect(jest.mocked(trace.getTracer)).toHaveBeenCalledWith('my-app');
  });

  it('parents local tool spans to the active agent span', async () => {
    const root = tracing.startRootSpan('input');
    const rootSpan = spanNamed(tracer, 'trueforge.agent.run');

    const result = await root.runInContext(() =>
      tracing.withLocalToolSpan(
        { displayName: 'Notes', toolName: 'write_note', input: SECRET_TOOL_INPUT, enabled: true },
        async span => {
          span.setOutput(SECRET_TOOL_OUTPUT);
          span.setSandboxId('sbx-123');
          return 'ok';
        },
      ),
    );

    expect(result).toBe('ok');
    const toolSpan = spanNamed(tracer, 'trueforge.local_tool write_note');
    expect(toolSpan.parent).toBe(rootSpan);
    expect(toolSpan.kind).toBe(SpanKind.INTERNAL);
    expect(toolSpan.status.code).toBe(SpanStatusCode.OK);
    expect(toolSpan.attributes).toMatchObject({
      'trueforge.tool.name': 'write_note',
      'trueforge.tool.display_name': 'Notes',
      'trueforge.sandbox.id': 'sbx-123',
    });
    expect(snapshot(toolSpan)).not.toContain(SECRET_TOOL_INPUT);
    expect(snapshot(toolSpan)).not.toContain(SECRET_TOOL_OUTPUT);
    root.end();
  });

  it('creates no span when tracing is disabled for a tool', async () => {
    const root = tracing.startRootSpan('input');

    const result = await root.runInContext(() =>
      tracing.withLocalToolSpan(
        { displayName: 'Subagents', toolName: 'create_sub_agent', enabled: false },
        async () => 'done',
      ),
    );

    expect(result).toBe('done');
    expect(tracer.spans).toHaveLength(1);
    root.end();
  });

  it('traces remote MCP operations as client spans', async () => {
    const root = tracing.startRootSpan('input');
    const rootSpan = spanNamed(tracer, 'trueforge.agent.run');

    const result = await root.runInContext(() =>
      tracing.withRemoteMcpToolSpan(
        {
          method: 'tools/call',
          serverName: 'github',
          serverId: 'gh-1',
          serverUrl: 'https://api.github.test/mcp',
          toolName: 'list_issues',
          input: SECRET_TOOL_INPUT,
          enabled: true,
        },
        async span => {
          span.setNumberOfTools(42);
          span.setOutput(SECRET_TOOL_OUTPUT);
          return 'done';
        },
      ),
    );

    expect(result).toBe('done');
    const span = spanNamed(tracer, 'trueforge.remote_mcp github tools/call');
    expect(span.parent).toBe(rootSpan);
    expect(span.kind).toBe(SpanKind.CLIENT);
    expect(span.status.code).toBe(SpanStatusCode.OK);
    expect(span.attributes).toMatchObject({
      'trueforge.mcp.method': 'tools/call',
      'trueforge.mcp.server_name': 'github',
      'trueforge.mcp.server_id': 'gh-1',
      'trueforge.mcp.server_url': 'https://api.github.test/mcp',
      'trueforge.mcp.tool_name': 'list_issues',
      'trueforge.mcp.tools_count': 42,
    });
    expect(snapshot(span)).not.toContain(SECRET_TOOL_INPUT);
    expect(snapshot(span)).not.toContain(SECRET_TOOL_OUTPUT);
    root.end();
  });

  it('records every thread metric field as a span attribute', () => {
    const root = tracing.startRootSpan('input');
    const metrics: AgentThreadMetrics = {
      total_input_tokens: 1200,
      total_output_tokens: 340,
      total_tokens: 1540,
      total_cache_read_tokens: 900,
      total_cache_write_tokens: 100,
      total_reasoning_tokens: 40,
      total_cost_in_usd: 0.42,
      iterations: 7,
      total_tool_calls: 5,
      total_summarizations: 1,
      total_sub_agents: 2,
    };

    root.setMetrics(metrics);

    const span = spanNamed(tracer, 'trueforge.agent.run');
    expect(Object.keys(span.attributes).sort()).toEqual(
      [
        'trueforge.metrics.iterations',
        'trueforge.metrics.total_cache_read_tokens',
        'trueforge.metrics.total_cache_write_tokens',
        'trueforge.metrics.total_cost_in_usd',
        'trueforge.metrics.total_input_tokens',
        'trueforge.metrics.total_output_tokens',
        'trueforge.metrics.total_reasoning_tokens',
        'trueforge.metrics.total_sub_agents',
        'trueforge.metrics.total_summarizations',
        'trueforge.metrics.total_tokens',
        'trueforge.metrics.total_tool_calls',
      ].sort(),
    );
    expect(span.attributes).toMatchObject({
      'trueforge.metrics.total_input_tokens': 1200,
      'trueforge.metrics.total_output_tokens': 340,
      'trueforge.metrics.total_tokens': 1540,
      'trueforge.metrics.total_cache_read_tokens': 900,
      'trueforge.metrics.total_cache_write_tokens': 100,
      'trueforge.metrics.total_reasoning_tokens': 40,
      'trueforge.metrics.total_cost_in_usd': 0.42,
      'trueforge.metrics.iterations': 7,
      'trueforge.metrics.total_tool_calls': 5,
      'trueforge.metrics.total_summarizations': 1,
      'trueforge.metrics.total_sub_agents': 2,
    });
    root.end();
  });

  it('omits optional metric fields that are absent', () => {
    const root = tracing.startRootSpan('input');
    const metrics: AgentThreadMetrics = {
      total_input_tokens: 1,
      total_output_tokens: 2,
      total_tokens: 3,
      iterations: 4,
      total_tool_calls: 5,
      total_summarizations: 6,
      total_sub_agents: 7,
    };

    root.setMetrics(metrics);

    const span = spanNamed(tracer, 'trueforge.agent.run');
    expect(Object.keys(span.attributes).sort()).toEqual(
      [
        'trueforge.metrics.iterations',
        'trueforge.metrics.total_input_tokens',
        'trueforge.metrics.total_output_tokens',
        'trueforge.metrics.total_sub_agents',
        'trueforge.metrics.total_summarizations',
        'trueforge.metrics.total_tokens',
        'trueforge.metrics.total_tool_calls',
      ].sort(),
    );
    root.end();
  });

  it('never records prompts, tool inputs, outputs, or error text by default', async () => {
    const root = tracing.startRootSpan(JSON.stringify({ prompt: SECRET_PROMPT }));
    await root
      .runInContext(() =>
        tracing.withLocalToolSpan(
          { displayName: 'Notes', toolName: 'write_note', input: SECRET_TOOL_INPUT, enabled: true },
          async span => {
            span.setOutput(SECRET_TOOL_OUTPUT);
            throw new Error(SECRET_ERROR);
          },
        ),
      )
      .catch(() => undefined);
    root.setError(new Error(SECRET_ERROR));
    root.setMetrics({
      total_input_tokens: 10,
      total_output_tokens: 5,
      total_tokens: 15,
      iterations: 1,
      total_tool_calls: 1,
      total_summarizations: 0,
      total_sub_agents: 0,
    });
    root.end();

    const serialized = JSON.stringify(tracer.spans);
    for (const secret of [SECRET_PROMPT, SECRET_TOOL_INPUT, SECRET_TOOL_OUTPUT, SECRET_ERROR]) {
      expect(serialized).not.toContain(secret);
    }
    const toolSpan = spanNamed(tracer, 'trueforge.local_tool write_note');
    expect(toolSpan.status.message).toBe('Error');
  });

  it('keeps NOOP_AGENT_TRACING behaviour intact alongside the adapter', async () => {
    const result = await NOOP_AGENT_TRACING.withInitSpan(async () => 42);
    expect(result).toBe(42);

    const root = NOOP_AGENT_TRACING.startRootSpan('input');
    expect(root.startSubAgent('worker', 'input')).toBe(root);
    root.setSuccess();
    root.end();

    const toolResult = await NOOP_AGENT_TRACING.withLocalToolSpan(
      { displayName: 'Notes', toolName: 'write_note', enabled: true },
      async () => 'noop',
    );
    expect(toolResult).toBe('noop');
    expect(tracer.spans).toHaveLength(0);
  });

  it('records root spans started by the adapter as separate traces', () => {
    const first = tracing.startRootSpan('first');
    const second = tracing.startRootSpan('second');

    expect(spanAt(tracer, 0).name).toBe('trueforge.agent.run');
    expect(spanAt(tracer, 1).name).toBe('trueforge.agent.run');
    expect(spanAt(tracer, 1).parent).toBeUndefined();

    first.end();
    second.end();
    expect(tracer.spans).toHaveLength(2);
  });
});
