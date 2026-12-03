import {
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE,
  REMOTE_ROUTE_BASE,
} from "@agentkib/runtime-protocol";
import { HttpError } from "./http-error";

export type PairedRateClass = "api" | "stream" | "probe" | "other";
export type RequestRateWindow = {
  count: number;
  until: number;
  paired?: Record<Exclude<PairedRateClass, "other">, number>;
};
export const REQUEST_RATE_WINDOW_MS = 60_000;
export const MAX_REQUEST_RATE_KEYS = 4096;
export const PAIRED_REQUEST_LIMIT = 600;
export const PAIRED_STREAM_LIMIT = 30;
export const PAIRED_PROBE_LIMIT = 30;
export const API_REQUEST_LIMIT = 180;
export const PAIRED_REST_LIMIT = PAIRED_REQUEST_LIMIT - PAIRED_STREAM_LIMIT - PAIRED_PROBE_LIMIT;

export function pairedRateClass(
  method: string | undefined,
  pathname: string,
  lan: boolean,
): PairedRateClass {
  if (!pathname.startsWith(`${REMOTE_ROUTE_BASE}/`) || (lan && method === "OPTIONS"))
    return "other";
  if (method === "GET") {
    if (pathname === `${REMOTE_ROUTE_BASE}${REMOTE_ROUTE.stream}`) return "stream";
    if (
      pathname === `${REMOTE_ROUTE_BASE}${REMOTE_ROUTE.info}` ||
      pathname === `${REMOTE_ROUTE_BASE}${REMOTE_ROUTE.access}`
    )
      return "probe";
  }
  return "api";
}

export function requestRateError(until: number, now: number): HttpError {
  return new HttpError(
    REMOTE_ERROR_CONTRACT.rateLimited.http.status,
    REMOTE_ERROR_CODES.rateLimited,
    Math.max(1, Math.ceil((until - now) / 1000)),
  );
}
