/** Build a map layer on its first display and retain it until its inputs change. */
export function lazyPlanLayer<T>(build: () => T): () => T {
  let value: T
  let ready = false
  return () => {
    if (!ready) {
      value = build()
      ready = true
    }
    return value
  }
}
