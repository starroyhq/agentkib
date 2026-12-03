import { WebReadRequests } from "../web-read";

export function assembleRuntimeProviders(
  inputs: ConstructorParameters<typeof WebReadRequests>,
  observers: {
    lanes: Parameters<WebReadRequests["observeLanes"]>[0];
    results: Parameters<WebReadRequests["observeResults"]>[0];
    leadEndpoint: Parameters<WebReadRequests["leadEndpoints"]>[0];
  },
): WebReadRequests {
  const owner = new WebReadRequests(...inputs);
  owner.observeLanes(observers.lanes);
  // Devin's history has no terminal marker. Record results from its managed runner.
  owner.observeResults(observers.results);
  owner.leadEndpoints(observers.leadEndpoint);
  return owner;
}
