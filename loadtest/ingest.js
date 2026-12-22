import http from "k6/http";
import { check, sleep } from "k6";
import { Counter } from "k6/metrics";

const BASE_URL = __ENV.BASE_URL || "http://localhost:8000";
const MODE = __ENV.MODE || "throughput"; // "throughput" or "rate_limit"
const RAW_KEYS = __ENV.API_KEYS || __ENV.API_KEY || "";
const API_KEYS = RAW_KEYS.split(",").map((k) => k.trim()).filter(Boolean);

if (API_KEYS.length === 0) {
  throw new Error("Set API_KEY (or comma-separated API_KEYS) before running k6.");
}

const accepted202 = new Counter("accepted_202");
const rateLimited429 = new Counter("rate_limited_429");
const unexpectedErrors = new Counter("unexpected_errors");

export const options =
  MODE === "rate_limit"
    ? {
        vus: 5,
        iterations: 100,
        thresholds: {
          rate_limited_429: ["count>0"],
          unexpected_errors: ["count==0"],
        },
      }
    : {
        stages: [
          { duration: "10s", target: 10 }, // ramp up
          { duration: "30s", target: 25 }, // steady load
          { duration: "10s", target: 0 },  // ramp down
        ],
        thresholds: {
          http_req_duration: ["p(95)<200"],
          unexpected_errors: ["count==0"],
        },
      };

export default function () {
  // Spread traffic across all provided tenant API keys (if multiple were passed).
  const apiKey = API_KEYS[(__VU - 1) % API_KEYS.length];
  const idempotencyKey = `k6-${MODE}-${__VU}-${__ITER}-${Date.now()}`;

  const payload = JSON.stringify({
    type: "order.paid",
    payload: { order_id: __VU * 100000 + __ITER, source: "k6" },
  });

  const res = http.post(`${BASE_URL}/events`, payload, {
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "Idempotency-Key": idempotencyKey,
    },
    // Treat 429 as an expected response in k6's built-in http_req_failed metric for rate_limit mode.
    responseCallback:
      MODE === "rate_limit"
        ? http.expectedStatuses(202, 429)
        : http.expectedStatuses(202),
  });

  if (res.status === 202) {
    accepted202.add(1);
  } else if (res.status === 429) {
    rateLimited429.add(1);
  } else {
    unexpectedErrors.add(1);
  }

  check(res, {
    "status is expected": (r) =>
      MODE === "rate_limit" ? r.status === 202 || r.status === 429 : r.status === 202,
  });

  if (MODE === "throughput") sleep(0.05);
}
