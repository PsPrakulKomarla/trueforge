import {
  context,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Attributes,
  type AttributeValue,
  type Context,
  type ContextManager,
  type Exception,
  type Span,
  type SpanContext,
  type SpanKind,
  type SpanOptions,
  type SpanStatus,
  type TimeInput,
  type Tracer,
} from '@opentelemetry/api';
import { AsyncLocalStorage } from 'node:async_hooks';

export class FakeSpan implements Span {
  name: string;
  readonly parent: Span | undefined;
  kind: SpanKind | undefined;
  readonly attributes: Attributes = {};
  readonly events: { name: string; attributes?: Attributes }[] = [];
  status: SpanStatus = { code: SpanStatusCode.UNSET };
  ended = false;

  constructor(name: string, parent: Span | undefined) {
    this.name = name;
    this.parent = parent;
  }

  spanContext(): SpanContext {
    return { traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: TraceFlags.SAMPLED };
  }

  setAttribute(key: string, value: AttributeValue): this {
    this.attributes[key] = value;
    return this;
  }

  setAttributes(attributes: Attributes): this {
    for (const [key, value] of Object.entries(attributes)) {
      if (value !== undefined) {
        this.attributes[key] = value;
      }
    }
    return this;
  }

  setStatus(status: SpanStatus): this {
    this.status = status;
    return this;
  }

  updateName(name: string): this {
    this.name = name;
    return this;
  }

  addEvent(name: string, attributesOrStartTime?: Attributes | TimeInput, startTime?: TimeInput): this {
    void startTime;
    const attributes =
      attributesOrStartTime !== undefined && isAttributes(attributesOrStartTime) ? attributesOrStartTime : undefined;
    this.events.push(attributes === undefined ? { name } : { name, attributes });
    return this;
  }

  addLink(): this {
    return this;
  }

  addLinks(): this {
    return this;
  }

  recordException(exception: Exception, time?: TimeInput): void {
    void time;
    const attributes: Attributes = {};
    if (typeof exception === 'string') {
      attributes['exception.message'] = exception;
    } else {
      if (exception.name !== undefined) {
        attributes['exception.type'] = exception.name;
      }
      if (exception.message !== undefined) {
        attributes['exception.message'] = exception.message;
      }
      if (exception.stack !== undefined) {
        attributes['exception.stacktrace'] = exception.stack;
      }
      if (exception.code !== undefined) {
        attributes['exception.code'] = exception.code;
      }
    }
    this.events.push({ name: 'exception', attributes });
  }

  end(): void {
    this.ended = true;
  }

  isRecording(): boolean {
    return true;
  }
}

function isAttributes(value: Attributes | TimeInput): value is Attributes {
  return typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

export class FakeTracer implements Tracer {
  readonly spans: FakeSpan[] = [];

  reset(): void {
    this.spans.length = 0;
  }

  startSpan(name: string, options?: SpanOptions, parentContext?: Context): Span {
    const parent = trace.getSpan(parentContext ?? context.active());
    const span = new FakeSpan(name, parent);
    if (options?.kind !== undefined) {
      span.kind = options.kind;
    }
    if (options?.attributes !== undefined) {
      span.setAttributes(options.attributes);
    }
    this.spans.push(span);
    return span;
  }

  startActiveSpan<F extends (span: Span) => unknown>(name: string, fn: F): ReturnType<F>;
  startActiveSpan<F extends (span: Span) => unknown>(name: string, options: SpanOptions, fn: F): ReturnType<F>;
  startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    options: SpanOptions,
    context: Context,
    fn: F,
  ): ReturnType<F>;
  startActiveSpan<F extends (span: Span) => unknown>(
    name: string,
    optionsOrFn?: SpanOptions | F,
    contextOrFn?: Context | F,
    fn?: F,
  ): unknown {
    const callback =
      typeof optionsOrFn === 'function' ? optionsOrFn : typeof contextOrFn === 'function' ? contextOrFn : fn;
    if (callback === undefined) {
      throw new Error('FakeTracer.startActiveSpan requires a callback');
    }
    const options = typeof optionsOrFn === 'object' ? optionsOrFn : undefined;
    const parentContext = typeof contextOrFn === 'object' ? contextOrFn : undefined;
    return callback(this.startSpan(name, options, parentContext));
  }
}

/**
 * Minimal `AsyncLocalStorage`-backed `ContextManager` so tests can exercise real
 * async context propagation without adding `@opentelemetry/context-async-hooks`.
 */
export class AsyncTestContextManager implements ContextManager {
  private readonly storage = new AsyncLocalStorage<Context>();

  active(): Context {
    return this.storage.getStore() ?? ROOT_CONTEXT;
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    ctx: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.storage.run(ctx, () => fn.call(thisArg, ...args));
  }

  bind<T>(_ctx: Context, target: T): T {
    return target;
  }

  enable(): this {
    return this;
  }

  disable(): this {
    return this;
  }
}

/** Replaces the global tracer lookup with a recording fake for one test file. */
export function installFakeTracer(): { tracer: FakeTracer; restore: () => void } {
  const tracer = new FakeTracer();
  const spy = jest.spyOn(trace, 'getTracer').mockReturnValue(tracer);
  return {
    tracer,
    restore: () => {
      spy.mockRestore();
    },
  };
}

export function activeSpan(): Span | undefined {
  return trace.getSpan(context.active());
}

export function spanNamed(tracer: FakeTracer, name: string): FakeSpan {
  const span = tracer.spans.find(candidate => candidate.name === name);
  if (span === undefined) {
    throw new Error(`no span named "${name}" (spans: ${tracer.spans.map(candidate => candidate.name).join(', ')})`);
  }
  return span;
}

export function spanAt(tracer: FakeTracer, index: number): FakeSpan {
  const span = tracer.spans[index];
  if (span === undefined) {
    throw new Error(`no span at index ${String(index)}`);
  }
  return span;
}
