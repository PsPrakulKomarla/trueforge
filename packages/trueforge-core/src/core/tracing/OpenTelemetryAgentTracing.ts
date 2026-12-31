import {
  context,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import type { AgentThreadMetrics } from '../runtime/metrics';
import type {
  AgentExecutionTrace,
  AgentLocalToolSpanInput,
  AgentLocalToolTrace,
  AgentRemoteMcpToolSpanInput,
  AgentRemoteMcpToolTrace,
  AgentTracing,
} from './AgentTracing';

const DEFAULT_TRACER_NAME = 'trueforge';

const INIT_SPAN_NAME = 'trueforge.init';
const ROOT_SPAN_NAME = 'trueforge.agent.run';
const SUBAGENT_SPAN_NAME = 'trueforge.subagent.run';
const LOCAL_TOOL_SPAN_PREFIX = 'trueforge.local_tool ';
const REMOTE_MCP_SPAN_PREFIX = 'trueforge.remote_mcp ';

export interface OpenTelemetryAgentTracingOptions {
  /** Instrumentation scope name for spans created by this adapter. Defaults to `trueforge`. */
  tracerName?: string | undefined;
  /**
   * Opt-in: record error messages and stack traces on spans. Off by default because error
   * text can carry user content; only the error category (e.g. `TypeError`) is recorded otherwise.
   */
  recordErrorDetails?: boolean | undefined;
}

const DISABLED_LOCAL_TOOL_TRACE: AgentLocalToolTrace = {
  setOutput: () => {
    /* no-op: disabled spans record nothing */
  },
  setSandboxId: () => {
    /* no-op: disabled spans record nothing */
  },
};

const DISABLED_REMOTE_MCP_TOOL_TRACE: AgentRemoteMcpToolTrace = {
  setOutput: () => {
    /* no-op: disabled spans record nothing */
  },
  setNumberOfTools: () => {
    /* no-op: disabled spans record nothing */
  },
};

/** Error class name, or the JS type for non-`Error` throws — safe to record; the message is not. */
function errorCategory(error: unknown): string {
  if (error instanceof Error) {
    return error.name || 'Error';
  }
  if (error === null) {
    return 'null';
  }
  return typeof error;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return typeof error === 'string' ? error : String(error);
}

/** Exactly the `AgentThreadMetrics` fields — no derived or invented metrics. */
function metricAttributes(metrics: AgentThreadMetrics): Attributes {
  const attributes: Attributes = {
    'trueforge.metrics.total_input_tokens': metrics.total_input_tokens,
    'trueforge.metrics.total_output_tokens': metrics.total_output_tokens,
    'trueforge.metrics.total_tokens': metrics.total_tokens,
    'trueforge.metrics.iterations': metrics.iterations,
    'trueforge.metrics.total_tool_calls': metrics.total_tool_calls,
    'trueforge.metrics.total_summarizations': metrics.total_summarizations,
    'trueforge.metrics.total_sub_agents': metrics.total_sub_agents,
  };
  if (metrics.total_cache_read_tokens !== undefined) {
    attributes['trueforge.metrics.total_cache_read_tokens'] = metrics.total_cache_read_tokens;
  }
  if (metrics.total_cache_write_tokens !== undefined) {
    attributes['trueforge.metrics.total_cache_write_tokens'] = metrics.total_cache_write_tokens;
  }
  if (metrics.total_reasoning_tokens !== undefined) {
    attributes['trueforge.metrics.total_reasoning_tokens'] = metrics.total_reasoning_tokens;
  }
  if (metrics.total_cost_in_usd !== undefined) {
    attributes['trueforge.metrics.total_cost_in_usd'] = metrics.total_cost_in_usd;
  }
  return attributes;
}

interface SpanExecutionTraceDeps {
  span: Span;
  spanContext: Context;
  enter(context: Context): void;
  exit(context: Context): void;
  startSubAgent(input: { name: string }): AgentExecutionTrace;
  recordError(error: unknown): void;
}

class SpanExecutionTrace implements AgentExecutionTrace {
  private readonly deps: SpanExecutionTraceDeps;
  private ended = false;

  constructor(deps: SpanExecutionTraceDeps) {
    this.deps = deps;
  }

  runInContext<T>(operation: () => T): T {
    this.deps.enter(this.deps.spanContext);
    return context.with(this.deps.spanContext, operation);
  }

  startSubAgent(name: string): AgentExecutionTrace {
    return this.deps.startSubAgent({ name });
  }

  setOutput(): void {
    /* no-op: agent output is user content and is never recorded */
  }

  setMetrics(metrics: AgentThreadMetrics): void {
    if (this.ended) {
      return;
    }
    this.deps.span.setAttributes(metricAttributes(metrics));
  }

  setError(error: unknown): void {
    if (this.ended) {
      return;
    }
    this.deps.recordError(error);
  }

  setSuccess(): void {
    if (this.ended) {
      return;
    }
    this.deps.span.setStatus({ code: SpanStatusCode.OK });
  }

  end(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.deps.exit(this.deps.spanContext);
    this.deps.span.end();
  }
}

/**
 * `AgentTracing` implementation backed by the OpenTelemetry API. Spans nest correctly with a
 * registered `ContextManager`; without one (the API default is a no-op manager) the adapter
 * tracks the running execution itself so tool spans still parent to their agent span.
 */
export class OpenTelemetryAgentTracing implements AgentTracing {
  private readonly tracer: Tracer;
  private readonly recordErrorDetails: boolean;
  /**
   * Context of the span currently executing, kept for hosts that never register a
   * `ContextManager`. Consulted only when `context.active()` carries no span.
   */
  private executionContext: Context | undefined;

  constructor(options: OpenTelemetryAgentTracingOptions = {}) {
    this.tracer = trace.getTracer(options.tracerName ?? DEFAULT_TRACER_NAME);
    this.recordErrorDetails = options.recordErrorDetails ?? false;
  }

  async withInitSpan<T>(operation: () => Promise<T>): Promise<T> {
    const parentContext = this.currentParentContext();
    const span = this.tracer.startSpan(INIT_SPAN_NAME, { kind: SpanKind.INTERNAL }, parentContext);
    const spanContext = trace.setSpan(parentContext, span);
    const previous = this.executionContext;
    this.executionContext = spanContext;
    try {
      const result = await context.with(spanContext, operation);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      this.recordSpanError(span, error);
      throw error;
    } finally {
      if (this.executionContext === spanContext) {
        this.executionContext = previous;
      }
      span.end();
    }
  }

  // `input` is the prompt; payload text is intentionally never recorded.
  startRootSpan(_input: string): AgentExecutionTrace {
    void _input;
    // Roots parent to the ambient active context only: a stale fallback context from an
    // earlier root must never become the parent of a later, independent turn.
    const parentContext = context.active();
    const span = this.tracer.startSpan(ROOT_SPAN_NAME, { kind: SpanKind.INTERNAL }, parentContext);
    const spanContext = trace.setSpan(parentContext, span);
    this.executionContext = spanContext;
    return this.createExecutionTrace({ span, spanContext });
  }

  async withLocalToolSpan<T>(
    input: AgentLocalToolSpanInput,
    operation: (span: AgentLocalToolTrace) => Promise<T>,
  ): Promise<T> {
    if (!input.enabled) {
      return operation(DISABLED_LOCAL_TOOL_TRACE);
    }
    const parentContext = this.currentParentContext();
    const attributes: Attributes = {
      'trueforge.tool.name': input.toolName,
      'trueforge.tool.display_name': input.displayName,
    };
    const span = this.tracer.startSpan(
      `${LOCAL_TOOL_SPAN_PREFIX}${input.toolName}`,
      { kind: SpanKind.INTERNAL, attributes },
      parentContext,
    );
    const spanContext = trace.setSpan(parentContext, span);
    try {
      const result = await context.with(spanContext, () =>
        operation({
          setOutput: () => {
            /* no-op: tool output may contain user content */
          },
          setSandboxId: sandboxId => {
            span.setAttribute('trueforge.sandbox.id', sandboxId);
          },
        }),
      );
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      this.recordSpanError(span, error);
      throw error;
    } finally {
      span.end();
    }
  }

  async withRemoteMcpToolSpan<T>(
    input: AgentRemoteMcpToolSpanInput,
    operation: (span: AgentRemoteMcpToolTrace) => Promise<T>,
  ): Promise<T> {
    if (!input.enabled) {
      return operation(DISABLED_REMOTE_MCP_TOOL_TRACE);
    }
    const parentContext = this.currentParentContext();
    const attributes: Attributes = {
      'trueforge.mcp.method': input.method,
      'trueforge.mcp.server_name': input.serverName,
      'trueforge.mcp.server_id': input.serverId,
      // Redacted upstream by `redactUrlForTrace` before it reaches the tracer.
      'trueforge.mcp.server_url': input.serverUrl,
    };
    if (input.toolName !== undefined) {
      attributes['trueforge.mcp.tool_name'] = input.toolName;
    }
    const span = this.tracer.startSpan(
      `${REMOTE_MCP_SPAN_PREFIX}${input.serverName} ${input.method}`,
      { kind: SpanKind.CLIENT, attributes },
      parentContext,
    );
    const spanContext = trace.setSpan(parentContext, span);
    try {
      const result = await context.with(spanContext, () =>
        operation({
          setOutput: () => {
            /* no-op: tool output may contain user content */
          },
          setNumberOfTools: count => {
            span.setAttribute('trueforge.mcp.tools_count', count);
          },
        }),
      );
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      this.recordSpanError(span, error);
      throw error;
    } finally {
      span.end();
    }
  }

  private currentParentContext(): Context {
    const active = context.active();
    if (trace.getSpan(active) !== undefined) {
      return active;
    }
    return this.executionContext ?? active;
  }

  private createExecutionTrace(input: { span: Span; spanContext: Context }): AgentExecutionTrace {
    const { span, spanContext } = input;
    return new SpanExecutionTrace({
      span,
      spanContext,
      enter: ctx => {
        this.executionContext = ctx;
      },
      exit: ctx => {
        if (this.executionContext === ctx) {
          this.executionContext = undefined;
        }
      },
      startSubAgent: ({ name }) => this.startSubAgentTrace(spanContext, name),
      recordError: error => {
        this.recordSpanError(span, error);
      },
    });
  }

  private startSubAgentTrace(parentContext: Context, name: string): AgentExecutionTrace {
    const span = this.tracer.startSpan(
      SUBAGENT_SPAN_NAME,
      { kind: SpanKind.INTERNAL, attributes: { 'trueforge.subagent.name': name } },
      parentContext,
    );
    const spanContext = trace.setSpan(parentContext, span);
    return this.createExecutionTrace({ span, spanContext });
  }

  private recordSpanError(span: Span, error: unknown): void {
    const category = errorCategory(error);
    if (this.recordErrorDetails) {
      span.recordException(error instanceof Error || typeof error === 'string' ? error : String(error));
      span.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage(error) });
    } else {
      span.addEvent('exception', { 'exception.type': category });
      span.setStatus({ code: SpanStatusCode.ERROR, message: category });
    }
  }
}
