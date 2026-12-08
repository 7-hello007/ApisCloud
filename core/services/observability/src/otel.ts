import {
  context,
  isSpanContextValid,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Context,
  type Span,
} from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { NodeSDK } from '@opentelemetry/sdk-node';

export interface TraceCarrier {
  trace_id: string;
  span_id: string;
  trace_flags?: number;
}

export function currentTrace(): TraceCarrier | undefined {
  const span = trace.getSpanContext(context.active());
  if (!span || !isSpanContextValid(span)) return undefined;
  return { trace_id: span.traceId, span_id: span.spanId, trace_flags: span.traceFlags & 1 };
}

export function currentTraceHeader(): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent;
}

function remoteParent(event: TraceCarrier): Context | undefined {
  const span = {
    traceId: event.trace_id,
    spanId: event.span_id,
    traceFlags: event.trace_flags ?? TraceFlags.NONE,
    isRemote: true,
  };
  if (span.traceFlags !== TraceFlags.SAMPLED || !isSpanContextValid(span)) return undefined;
  return trace.setSpanContext(ROOT_CONTEXT, span);
}

async function finish<T>(spans: Span[], work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    for (const span of spans) span.setStatus({ code: SpanStatusCode.ERROR });
    throw err;
  } finally {
    for (const span of spans) span.end();
  }
}

export function createServiceTracing(serviceName: string) {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  const sdk = endpoint
    ? new NodeSDK({
        serviceName,
        traceExporter: new OTLPTraceExporter({ url: endpoint }),
        metricReaders: [],
        logRecordProcessors: [],
      })
    : undefined;
  sdk?.start();
  const tracer = trace.getTracer('apiscloud');

  return {
    enabled: Boolean(sdk),

    request<T>(name: string, header: unknown, work: () => Promise<T>): Promise<T> {
      if (!sdk) return work();
      const parent =
        typeof header === 'string'
          ? propagation.extract(ROOT_CONTEXT, { traceparent: header })
          : ROOT_CONTEXT;
      return tracer.startActiveSpan(name, { kind: SpanKind.SERVER }, parent, (span) =>
        finish([span], work),
      );
    },

    publish<T>(topic: string, work: () => Promise<T>): Promise<T> {
      if (!sdk) return work();
      return tracer.startActiveSpan(
        'kafka.publish',
        { kind: SpanKind.PRODUCER, attributes: { 'messaging.destination.name': topic } },
        (span) => finish([span], work),
      );
    },

    resume<T>(
      name: string,
      carrier: TraceCarrier,
      work: () => Promise<T>,
      linkedCarrier?: TraceCarrier,
    ): Promise<T> {
      const parent = sdk && remoteParent(carrier);
      if (!parent) return work();
      const linkedParent = linkedCarrier && remoteParent(linkedCarrier);
      const linkedSpan = linkedParent && trace.getSpanContext(linkedParent);
      return tracer.startActiveSpan(
        name,
        {
          kind: SpanKind.CONSUMER,
          links:
            linkedSpan && linkedSpan.traceId !== carrier.trace_id ? [{ context: linkedSpan }] : [],
        },
        parent,
        (span) => finish([span], work),
      );
    },

    publishAggregate<T>(
      topic: string,
      inputs: Iterable<TraceCarrier>,
      work: () => Promise<T>,
    ): Promise<T> {
      if (!sdk) return work();
      const links = [];
      for (const input of inputs) {
        const parent = remoteParent(input);
        const span = parent && trace.getSpanContext(parent);
        if (span) links.push({ context: span });
      }
      if (links.length === 0) return work();
      return tracer.startActiveSpan(
        'telemetry.aggregate.publish',
        { kind: SpanKind.PRODUCER, links, attributes: { 'messaging.destination.name': topic } },
        ROOT_CONTEXT,
        (span) => finish([span], work),
      );
    },

    consume<T>(
      name: string,
      carriers: readonly TraceCarrier[],
      work: () => Promise<T>,
    ): Promise<T> {
      if (!sdk) return work();
      const spans: Span[] = [];
      for (const event of carriers) {
        const parent = remoteParent(event);
        if (parent) spans.push(tracer.startSpan(name, { kind: SpanKind.CONSUMER }, parent));
      }
      return finish(spans, work);
    },

    async stop(): Promise<void> {
      await sdk?.shutdown();
    },
  };
}

export type ServiceTracing = ReturnType<typeof createServiceTracing>;
