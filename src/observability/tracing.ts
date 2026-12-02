import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK } from '@opentelemetry/sdk-node';

export async function startTracing(
  endpoint: string,
  serviceName: string,
): Promise<NodeSDK | undefined> {
  if (!endpoint.trim()) return undefined;
  process.env.OTEL_SERVICE_NAME = serviceName;
  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter({ url: endpoint }),
    instrumentations: [getNodeAutoInstrumentations()],
  });
  sdk.start();
  return sdk;
}
