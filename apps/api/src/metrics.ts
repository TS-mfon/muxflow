import { Counter, Histogram, Registry, collectDefaultMetrics } from "prom-client";

export class ApiMetrics {
  readonly register: Registry;
  readonly httpRequests: Counter<"method" | "route" | "status">;
  readonly httpDuration: Histogram<"method" | "route" | "status">;

  constructor() {
    this.register = new Registry();
    collectDefaultMetrics({ register: this.register, prefix: "muxflow_" });
    this.httpRequests = new Counter({
      name: "muxflow_api_http_requests_total",
      help: "Total HTTP requests handled by the MUXFLOW API",
      labelNames: ["method", "route", "status"],
      registers: [this.register],
    });
    this.httpDuration = new Histogram({
      name: "muxflow_api_http_request_duration_seconds",
      help: "HTTP request duration for the MUXFLOW API",
      labelNames: ["method", "route", "status"],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: [this.register],
    });
  }

  async render(): Promise<string> {
    return this.register.metrics();
  }
}
