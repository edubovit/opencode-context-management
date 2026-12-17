import { AsyncLocalStorage } from "node:async_hooks"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, type Context } from "effect"

// fromPromise runs API methods in the plugin's activation context. On 2.6
// that context cannot hydrate disk-backed media. Run only the public history
// read with the invoking hook/RPC's services, keeping the adapter's codecs,
// error mapping and cancellation. Concurrent callers must never share scope.
export function withHistoryContext(host: Plugin.Context): Plugin.Context {
  const calls = new AsyncLocalStorage<Context.Context<never>>()
  function invoke<A, E>(effect: Effect.Effect<A, E>) {
    return Effect.gen(function* () {
      const runtime = yield* Effect.context()
      const exit = yield* Effect.promise(signal =>
        calls.run(runtime, () => Effect.runPromiseExitWith(runtime)(effect, { signal })))
      return yield* exit
    })
  }
  const register: typeof host.rpc.register = (definition, handlers) => {
    const entries = Object.entries(handlers).map(([name, handler]) =>
      [name, (...args: Parameters<typeof handler>) => invoke(handler(...args))])
    return host.rpc.register(definition, Object.fromEntries(entries) as typeof handlers)
  }
  return {
    ...host,
    rpc: Object.assign(host.rpc.bind(host), { register }),
    session: {
      ...host.session,
      hook: (name, callback, options) => host.session.hook(name, event => invoke(callback(event)), options),
      context: input => {
        const runtime = calls.getStore()
        const read = host.session.context(input)
        return runtime ? Effect.provideContext(read, runtime) : read
      },
    },
  }
}
