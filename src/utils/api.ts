export function processEndpoint(endpoint: string): string {
  return endpoint.replace(/\/+$/, "").replace(/\/find_routes$/, "")
}
