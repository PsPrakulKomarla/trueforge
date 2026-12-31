import { context, type Span } from '@opentelemetry/api';
import { OpenTelemetryAgentTracing } from '../../../src/core/tracing/OpenTelemetryAgentTracing';
import {
  activeSpan,
  AsyncTestContextManager,
  installFakeTracer,
  spanAt,
  spanNamed,
  type FakeTracer,
} from './otelTestHelpers';

// Registers a real async context manager (the API defaults to a no-op one) so these tests
// exercise OTel-standard context propagation across awaits and interleaved executions.
beforeAll(() => {
  expect(context.setGlobalContextManager(new AsyncTestContextManager())).toBe(true);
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
  context.disable();
});

describe('OpenTelemetryAgentTracing with a registered context manager', () => {
  it('activates the agent span for the whole runInContext operation', async () => {
    const root = tracing.startRootSpan('input');
    const rootSpan = spanNamed(tracer, 'trueforge.agent.run');

    const seen = await root.runInContext(async () => {
      const before = activeSpan();
      await Promise.resolve();
      return { before, after: activeSpan() };
    });

    expect(seen.before).toBe(rootSpan);
    expect(seen.after).toBe(rootSpan);
    expect(activeSpan()).toBeUndefined();
    root.end();
  });

  it('restores the previous context when the operation throws', async () => {
    const root = tracing.startRootSpan('input');

    await expect(
      root.runInContext(async () => {
        expect(activeSpan()).toBe(spanNamed(tracer, 'trueforge.agent.run'));
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(activeSpan()).toBeUndefined();
    root.end();
  });

  it('nests the init span under the running agent span', async () => {
    const root = tracing.startRootSpan('input');
    const rootSpan = spanNamed(tracer, 'trueforge.agent.run');

    await root.runInContext(() =>
      tracing.withInitSpan(async () => {
        const initSpan = spanNamed(tracer, 'trueforge.init');
        expect(initSpan.parent).toBe(rootSpan);
        expect(activeSpan()).toBe(initSpan);
      }),
    );

    expect(spanNamed(tracer, 'trueforge.init').ended).toBe(true);
    root.end();
  });

  it('activates the tool span while the tool runs', async () => {
    const root = tracing.startRootSpan('input');
    let activeDuringTool: Span | undefined = undefined;

    await root.runInContext(() =>
      tracing.withLocalToolSpan({ displayName: 'Notes', toolName: 'write_note', enabled: true }, async () => {
        activeDuringTool = activeSpan();
        return 'ok';
      }),
    );

    expect(activeDuringTool).toBe(spanNamed(tracer, 'trueforge.local_tool write_note'));
    root.end();
  });

  it('parents sub-agent tool spans to the sub-agent span', async () => {
    const root = tracing.startRootSpan('input');
    const rootSpan = spanNamed(tracer, 'trueforge.agent.run');
    const subAgent = root.startSubAgent('worker', 'input');
    const subSpan = spanNamed(tracer, 'trueforge.subagent.run');
    expect(subSpan.parent).toBe(rootSpan);

    await subAgent.runInContext(() =>
      tracing.withLocalToolSpan({ displayName: 'Notes', toolName: 'write_note', enabled: true }, async () => 'ok'),
    );

    expect(spanNamed(tracer, 'trueforge.local_tool write_note').parent).toBe(subSpan);
    subAgent.end();
    root.end();
  });

  it('isolates interleaved async executions', async () => {
    const first = tracing.startRootSpan('first');
    const second = tracing.startRootSpan('second');
    const firstSpan = spanAt(tracer, 0);
    const secondSpan = spanAt(tracer, 1);
    const order: string[] = [];

    const firstRun = first.runInContext(async () => {
      await new Promise(resolve => setTimeout(resolve, 15));
      order.push('first');
      return activeSpan();
    });
    const secondRun = second.runInContext(async () => {
      await new Promise(resolve => setTimeout(resolve, 1));
      order.push('second');
      return activeSpan();
    });

    expect(await firstRun).toBe(firstSpan);
    expect(await secondRun).toBe(secondSpan);
    expect(order).toEqual(['second', 'first']);
    first.end();
    second.end();
  });
});
