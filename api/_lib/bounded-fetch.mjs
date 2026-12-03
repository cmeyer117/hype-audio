// A fetch with a time limit of its own, for the service-role Supabase clients:
//   createClient(url, key, { global: { fetch: boundedFetch() } })
// Without it a stalled database or storage call holds the request until the platform's function cap.
// A cut-off write may still have landed; the upload handlers already answer that with "retry unfinished uploads".
export const boundedFetch = (ms = 8000, fetchImpl = fetch) => (url, options = {}) => {
  const limit = AbortSignal.timeout(ms)
  return fetchImpl(url, { ...options, signal: options.signal ? AbortSignal.any([options.signal, limit]) : limit })
}
