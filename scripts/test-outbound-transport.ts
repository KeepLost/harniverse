/**
 * Vitest-wide outbound transport: the host projects exercise the `fetch` production sends with.
 * The launcher mounts it before the first plugin mounts; with no proxy exported here, every test
 * that reaches a local server goes through the same client, so the suite covers the transport the
 * process really runs on instead of the one Node ships.
 */
import { installPolicyFetch } from '@deepseek-ai/dsh-http-proxy'

installPolicyFetch()
